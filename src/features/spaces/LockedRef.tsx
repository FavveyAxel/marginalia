// Cadenas « Élément chiffré » : affiché à la place d'un élément qu'un élément commun cite et qu'un espace
// chiffré verrouillé contient (règle et limites : src/lib/lockedRefs.ts). Affichage seulement : rien
// n'est écrit, aucun titre ni extrait n'est connu ici. Un clic ouvre l'écran de déverrouillage de l'espace
// que la base indique (ou du seul espace verrouillé) ; sinon il informe.
import { useEffect, type CSSProperties, type MouseEvent as ReactMouseEvent } from 'react';
import { create } from 'zustand';
import { useShallow } from 'zustand/react/shallow';
import { Lock } from 'lucide-react';
import { useStore } from '../../lib/store';
import { host } from '../../lib/platform';
import { lockedRef, FILE_KINDS, type LockedCtx, type LockedKind } from '../../lib/lockedRefs';
import './spaces.css';

export type { LockedKind } from '../../lib/lockedRefs';

// ── Indices du processus principal (spaceOwners), en mémoire seulement ──
const useOwners = create<{ owners: Record<string, string>; asked: Record<string, true> }>(() => ({ owners: {}, asked: {} }));
let queue = new Set<string>();
let queued = false;
function ask(id: string) {
  if (useOwners.getState().asked[id] || queue.has(id) || !host.spaces?.heldBy) return;
  queue.add(id);
  if (queued) return;
  queued = true;
  queueMicrotask(async () => {
    const ids = [...queue];
    queue = new Set();
    queued = false;
    let got: Record<string, string> = {};
    try {
      got = (await host.spaces!.heldBy!(ids)) ?? {};
    } catch {
      /* indice indisponible : le cadenas se passe de lui */
    }
    useOwners.setState((s) => {
      const owners = { ...s.owners };
      const asked = { ...s.asked };
      for (const id of ids) {
        asked[id] = true;
        if (typeof got[id] === 'string') owners[id] = got[id];
      }
      return { owners, asked };
    });
  });
}

/** Espaces chiffrés verrouillés (identifiants), stables d'un rendu à l'autre. */
export function useLockedSpaces(): string[] {
  return useStore(useShallow((s) => (host.spaces ? s.workspaces.filter((w) => w.encrypted && !s.unlockedSpaces.includes(w.id)).map((w) => w.id) : [])));
}

function useCtx(): LockedCtx {
  const locked = useLockedSpaces();
  const trash = useStore((s) => s.trash);
  const activity = useStore((s) => s.activity);
  const owners = useOwners((s) => s.owners);
  return { locked, trash, activity, owners };
}

/**
 * Élément `kind:id` cité ; `exists` : présent dans l'interface. Rend l'espace à proposer si l'élément est
 * tenu par un espace chiffré verrouillé (`wsId` null : lequel, on ne sait pas), null sinon.
 */
export function useLockedRef(kind: LockedKind, id: string | null | undefined, exists: boolean): { wsId: string | null } | null {
  const ctx = useCtx();
  const want = !exists && !!id && ctx.locked.length > 0 && (FILE_KINDS.has(kind) || kind === 'map');
  useEffect(() => {
    if (want && id) ask(id);
  }, [want, id]);
  return exists ? null : lockedRef(kind, id, ctx);
}

/**
 * Éléments cités ABSENTS de l'interface (à l'appelant de les choisir), de natures diverses : ceux qu'un
 * espace chiffré verrouillé tient, avec l'espace à proposer. Les autres (supprimés) : écartés.
 */
export function useLockedList<T>(list: readonly T[], kindOf: (x: T) => LockedKind, idOf: (x: T) => string): { item: T; wsId: string | null }[] {
  const ctx = useCtx();
  const key = ctx.locked.length
    ? list
        .filter((x) => FILE_KINDS.has(kindOf(x)) || kindOf(x) === 'map')
        .map(idOf)
        .join('|')
    : '';
  useEffect(() => {
    if (key) for (const id of key.split('|')) ask(id);
  }, [key]);
  const out: { item: T; wsId: string | null }[] = [];
  for (const x of list) {
    const r = lockedRef(kindOf(x), idOf(x), ctx);
    if (r) out.push({ item: x, wsId: r.wsId });
  }
  return out;
}

/** Plusieurs identifiants d'une même nature, absents de l'interface : ceux qu'un espace verrouillé tient. */
export function useLockedRefs(kind: LockedKind, ids: readonly string[]): { id: string; wsId: string | null }[] {
  return useLockedList(ids, () => kind, (id) => id).map((r) => ({ id: r.item, wsId: r.wsId }));
}

/** Hors rendu (commande « Ouvrir »…) : comme useLockedRef, d'après l'état du moment. */
export function lockedNow(kind: LockedKind, id: string | null | undefined): { wsId: string | null } | null {
  const s = useStore.getState();
  const locked = host.spaces ? s.workspaces.filter((w) => w.encrypted && !s.unlockedSpaces.includes(w.id)).map((w) => w.id) : [];
  return lockedRef(kind, id, { locked, trash: s.trash, activity: s.activity, owners: useOwners.getState().owners });
}

/** Clic sur le cadenas : l'écran de déverrouillage de l'espace (s'il est connu), sinon une explication. */
export function openLocked(wsId: string | null) {
  const s = useStore.getState();
  const ws = wsId ? s.workspaces.find((w) => w.id === wsId && w.encrypted && !s.unlockedSpaces.includes(w.id)) : undefined;
  if (ws) s.navigate({ name: 'workspace', workspaceId: ws.id, groupId: null });
  else s.toast('Cet élément est dans un espace chiffré verrouillé. Déverrouillez l’espace pour le voir.', 'info');
}

export const LOCKED_LABEL = 'Élément chiffré';
export const LOCKED_HINT = 'Déverrouillez l’espace pour le voir';

function useTitle(wsId: string | null): string {
  const name = useStore((s) => (wsId ? s.workspaces.find((w) => w.id === wsId)?.name : undefined));
  return name ? `${LOCKED_LABEL}. Cliquer pour déverrouiller « ${name} ».` : `${LOCKED_LABEL}. ${LOCKED_HINT}.`;
}

/**
 * Le cadenas. `variant` : 'card' (bloc, dans une carte ou une liste), 'chip' (pastille, à la place d'un
 * nom), 'line' (ligne discrète, à la place d'un sous-titre), 'panel' (écran entier, à la place d'une vue),
 * 'mark' (marque sans action, dans un élément déjà cliquable).
 * `kind` : nature affichée en tête (seulement quand la citation la dit en clair), sinon rien.
 */
export function LockedRef({
  wsId,
  refKind,
  variant = 'card',
  kindLabel,
  className = '',
  style,
}: {
  wsId: string | null;
  refKind: LockedKind;
  variant?: 'card' | 'chip' | 'line' | 'panel' | 'mark';
  kindLabel?: string;
  className?: string;
  style?: CSSProperties;
}) {
  const title = useTitle(wsId);
  const click = (e: ReactMouseEvent) => {
    e.stopPropagation();
    e.preventDefault();
    openLocked(wsId);
  };
  const common = {
    'data-testid': 'locked-ref',
    'data-ref-kind': refKind,
    title,
    onClick: click,
    onDoubleClick: (e: ReactMouseEvent) => e.stopPropagation(),
    onMouseDown: (e: ReactMouseEvent) => e.stopPropagation(),
    style,
  };
  if (variant === 'chip')
    return (
      <button type="button" className={`sp-ref sp-ref-chip nodrag ${className}`} aria-label={`${LOCKED_LABEL}. ${LOCKED_HINT}`} {...common}>
        <Lock size={10} strokeWidth={2.2} /> {LOCKED_LABEL}
      </button>
    );
  if (variant === 'mark')
    // Dans un élément déjà cliquable (carte d'un espace, ligne d'une liste) : marque seule, sans action.
    return (
      <span className={`sp-ref sp-ref-line sp-ref-mark ${className}`} data-testid="locked-ref" data-ref-kind={refKind} title={title} style={style}>
        <Lock size={11} strokeWidth={2.2} /> {LOCKED_LABEL}
      </span>
    );
  if (variant === 'line')
    return (
      <span role="button" tabIndex={0} className={`sp-ref sp-ref-line ${className}`} aria-label={`${LOCKED_LABEL}. ${LOCKED_HINT}`} {...common}>
        <Lock size={11} strokeWidth={2.2} /> {LOCKED_LABEL}
      </span>
    );
  if (variant === 'panel')
    return (
      <div className={`sp-ref-panel anim-view ${className}`} data-testid="locked-ref-panel">
        <button type="button" className="sp-ref sp-ref-card sp-ref-big" {...common}>
          <span className="sp-ref-icon">
            <Lock size={20} strokeWidth={1.8} />
          </span>
          {kindLabel && <span className="sp-ref-kind">{kindLabel}</span>}
          <b className="sp-ref-label">{LOCKED_LABEL}</b>
          <span className="sp-ref-hint">{LOCKED_HINT}</span>
        </button>
      </div>
    );
  return (
    <button type="button" className={`sp-ref sp-ref-card nodrag ${className}`} {...common}>
      <span className="sp-ref-icon">
        <Lock size={15} strokeWidth={1.9} />
      </span>
      <span className="sp-ref-text">
        {kindLabel && <span className="sp-ref-kind">{kindLabel}</span>}
        <b className="sp-ref-label">{LOCKED_LABEL}</b>
        <span className="sp-ref-hint">{LOCKED_HINT}</span>
      </span>
    </button>
  );
}

/** Concepts d'un extrait absents de l'interface parce qu'un espace chiffré verrouillé les contient : une pastille chacun. */
export function LockedConceptChips({ ids }: { ids: readonly string[] }) {
  const missing = useStore(useShallow((s) => ids.filter((id) => !s.concepts.some((c) => c.id === id))));
  const locked = useLockedRefs('concept', missing);
  return (
    <>
      {locked.map((c) => (
        <LockedRef key={c.id} wsId={c.wsId} refKind="concept" variant="chip" />
      ))}
    </>
  );
}
