// Panneau de l'éditeur, contenu « Écrit » : un autre écrit lu à côté de celui qu'on rédige
// (lecture seule). Sélectionner un passage puis « Insérer » le reprend au curseur de l'écrit ;
// le copier-coller garde la mise en forme. « Échanger » ouvre l'écrit du panneau dans l'éditeur
// et met l'écrit courant à sa place dans le panneau.
//
// Le .docx est relu quand l'écrit du panneau change (updatedAt), jamais pendant la frappe dans
// l'écrit principal. Module chargé à la demande (React.lazy).
import { useEffect, useMemo, useRef, useState } from 'react';
import { useShallow } from 'zustand/react/shallow';
import { ArrowLeftRight, CornerDownLeft, FileText, Repeat2, Search } from 'lucide-react';
import { sealedDraftSpaces, useStore } from '../../lib/store';
import { host } from '../../lib/platform';
import { Skeleton } from '../../components/ui';
import type { DocModel } from './docx';
import { parseDocx } from './docx';
import { DocPreview } from './DocPreview';
import { DRAFT_FILE } from './impl';
import { fmtInt } from './save';

const norm = (x: string) => x.normalize('NFD').replace(/\p{Diacritic}/gu, '').toLowerCase();

function ago(t: number): string {
  const d = Date.now() - t;
  if (d < 60_000) return 'à l’instant';
  if (d < 3_600_000) return `il y a ${Math.round(d / 60_000)} min`;
  if (d < 86_400_000) return `il y a ${Math.round(d / 3_600_000)} h`;
  return new Date(t).toLocaleDateString('fr-FR', { day: 'numeric', month: 'short' });
}

/**
 * Écrits qu'on peut lire à côté de l'écrit `current` : les écrits communs, et ceux du même espace chiffré
 * que lui. Un écrit d'un espace chiffré n'est jamais proposé à côté d'un écrit commun (ni d'un autre
 * espace) : « Insérer » ou un copier-coller le ferait sortir de son espace, en clair, sans rien demander.
 */
function useSideDrafts(current: string) {
  const { drafts, unlocked, wsItems, workspaces, plans } = useStore(useShallow((s) => ({ drafts: s.drafts, unlocked: s.unlockedSpaces, wsItems: s.wsItems, workspaces: s.workspaces, plans: s.plans })));
  return useMemo(() => {
    if (!unlocked.length) return drafts;
    const spaces = sealedDraftSpaces(useStore.getState());
    const mine = spaces.get(current) ?? null;
    return drafts.filter((d) => (spaces.get(d.id) ?? null) === null || spaces.get(d.id) === mine);
  }, [drafts, unlocked, wsItems, workspaces, plans, current]); // eslint-disable-line react-hooks/exhaustive-deps
}

/** Choix d'un écrit (hors écrit courant) : recherche, les plus récemment modifiés en premier. */
export function DraftPicker({ exclude, currentId, onPick, onCancel }: { exclude: string; currentId: string | null; onPick(id: string): void; onCancel?: () => void }) {
  const drafts = useSideDrafts(exclude);
  const [q, setQ] = useState('');
  const [cursor, setCursor] = useState(0);
  const list = useMemo(() => {
    const nq = norm(q.trim());
    return drafts
      .filter((d) => d.id !== exclude && (!nq || norm(d.title || 'Sans titre').includes(nq)))
      .sort((a, b) => b.updatedAt - a.updatedAt)
      .slice(0, 80);
  }, [drafts, exclude, q]);
  useEffect(() => setCursor(0), [q]);
  const others = drafts.filter((d) => d.id !== exclude).length;
  return (
    <div className="ed-bookpick" role="dialog" aria-label="Choisir un écrit">
      <div className="ed-bookpick-head">
        <label className="ed-search">
          <Search size={14} />
          <input
            className="input"
            autoFocus
            placeholder="Rechercher un écrit"
            aria-label="Rechercher un écrit"
            value={q}
            onChange={(e) => setQ(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'ArrowDown') {
                e.preventDefault();
                setCursor((c) => Math.min(list.length - 1, c + 1));
              } else if (e.key === 'ArrowUp') {
                e.preventDefault();
                setCursor((c) => Math.max(0, c - 1));
              } else if (e.key === 'Enter' && list[cursor]) onPick(list[cursor].id);
              else if (e.key === 'Escape' && onCancel) onCancel();
            }}
          />
        </label>
        {onCancel && (
          <button className="btn btn-ghost btn-sm" onClick={onCancel}>
            Annuler
          </button>
        )}
      </div>
      <div className="ed-bookpick-list">
        {others === 0 ? (
          <div className="ed-extracts-empty">
            <strong>Pas d’autre écrit</strong>
            <span>Créez ou importez un autre écrit pour le lire ici, à côté de celui-ci.</span>
          </div>
        ) : list.length === 0 ? (
          <div className="ed-extracts-empty">
            <strong>Aucun écrit trouvé</strong>
            <span>Essayez un autre mot du titre.</span>
          </div>
        ) : (
          <>
            {!q && <div className="ed-bookpick-label">Récents</div>}
            {list.map((d, i) => (
              <button
                key={d.id}
                className={`ed-bookpick-item ${i === cursor ? 'is-cursor' : ''} ${d.id === currentId ? 'is-current' : ''}`}
                data-draft={d.id}
                onMouseEnter={() => setCursor(i)}
                onClick={() => onPick(d.id)}
              >
                <span className="ed-draftpick-icon" aria-hidden>
                  <FileText size={15} />
                </span>
                <span className="ed-bookpick-text">
                  <span className="truncate ed-bookpick-title">{d.title || 'Sans titre'}</span>
                  <span className="truncate ed-bookpick-author">
                    {fmtInt(d.wordCount)} mots · {ago(d.updatedAt)}
                  </span>
                </span>
              </button>
            ))}
          </>
        )}
      </div>
    </div>
  );
}

type Load = { state: 'loading' } | { state: 'ready'; model: DocModel } | { state: 'error' };

export default function DraftPane({
  draftId,
  currentDraftId,
  disabled,
  onPickDraft,
  onInsertText,
}: {
  /** Écrit affiché dans le panneau. */
  draftId: string | null;
  /** Écrit ouvert dans l'éditeur (exclu du choix). */
  currentDraftId: string;
  disabled: boolean;
  onPickDraft(id: string): void;
  onInsertText(text: string): void;
}) {
  const found = useStore(
    useShallow((s) => {
      const d = draftId && draftId !== currentDraftId ? s.drafts.find((x) => x.id === draftId) : undefined;
      return d ? { id: d.id, title: d.title, fileName: d.fileName, updatedAt: d.updatedAt, wordCount: d.wordCount } : null;
    }),
  );
  // Écrit gardé dans les préférences mais d'un autre espace chiffré que l'écrit courant : pas affiché.
  const side = useSideDrafts(currentDraftId);
  const meta = found && side.some((d) => d.id === found.id) ? found : null;
  const [picking, setPicking] = useState(false);
  const [load, setLoad] = useState<Load>({ state: 'loading' });
  const [sel, setSel] = useState('');
  const bodyRef = useRef<HTMLDivElement>(null);
  const scrollKey = useRef<string | null>(null);

  // Lecture du .docx ; position de défilement gardée quand le même écrit est relu.
  useEffect(() => {
    if (!meta) return;
    let alive = true;
    const same = scrollKey.current === meta.id;
    const top = same ? (bodyRef.current?.scrollTop ?? 0) : 0;
    if (!same) setLoad({ state: 'loading' });
    host
      .readFile(meta.id, meta.fileName || DRAFT_FILE)
      .then((data) => parseDocx(data))
      .then((model) => {
        if (!alive) return;
        scrollKey.current = meta.id;
        setLoad({ state: 'ready', model });
        requestAnimationFrame(() => {
          if (bodyRef.current) bodyRef.current.scrollTop = top;
        });
      })
      .catch(() => alive && setLoad({ state: 'error' }));
    return () => {
      alive = false;
    };
  }, [meta?.id, meta?.fileName, meta?.updatedAt]); // eslint-disable-line react-hooks/exhaustive-deps

  // Sélection dans l'écrit du panneau : bouton « Insérer ».
  useEffect(() => {
    const onSel = () => {
      const s = document.getSelection();
      const body = bodyRef.current;
      if (!s || s.isCollapsed || !body || !s.anchorNode || !body.contains(s.anchorNode) || !s.focusNode || !body.contains(s.focusNode)) return setSel('');
      setSel(s.toString().replace(/\s+/g, ' ').trim());
    };
    document.addEventListener('selectionchange', onSel);
    return () => document.removeEventListener('selectionchange', onSel);
  }, []);

  if (!meta) {
    return (
      <div className="ed-book ed-draftside">
        <DraftPicker exclude={currentDraftId} currentId={null} onPick={onPickDraft} />
      </div>
    );
  }

  const swap = () => {
    const s = useStore.getState();
    onPickDraft(currentDraftId);
    s.navigate({ name: 'write', draftId: meta.id });
  };

  return (
    <div className="ed-book ed-draftside" data-draft={meta.id}>
      <div className="ed-book-head">
        <button className="ed-book-title" onClick={() => setPicking(true)} title="Changer d’écrit" aria-label={`Changer d’écrit (actuel : ${meta.title || 'Sans titre'})`}>
          <span className="ed-draftpick-icon" aria-hidden>
            <FileText size={15} />
          </span>
          <span className="ed-book-title-text">
            <span className="truncate ed-book-title-main">{meta.title || 'Sans titre'}</span>
            <span className="truncate ed-book-title-sub">{fmtInt(meta.wordCount)} mots · lecture seule</span>
          </span>
          <ArrowLeftRight size={13} className="ed-book-swap" />
        </button>
        <button className="icon-btn sm" onClick={swap} title="Échanger : ouvrir cet écrit dans l’éditeur" aria-label="Échanger les deux écrits" data-testid="ed-draft-swap">
          <Repeat2 size={15} />
        </button>
      </div>
      <div className="ed-book-body">
        <div ref={bodyRef} className="ed-draftside-scroll">
          {load.state === 'loading' ? (
            <div className="ed-draftside-skel">
              <Skeleton height={22} width="60%" />
              <Skeleton lines={6} />
            </div>
          ) : load.state === 'error' ? (
            <div className="ed-extracts-empty">
              <strong>Lecture impossible</strong>
              <span>Le fichier de cet écrit n’a pas pu être lu. Ouvrez-le dans l’éditeur pour le vérifier.</span>
            </div>
          ) : (
            <div className="ver-paper ver-preview ed-draftside-paper">
              <DocPreview model={load.model} notes />
            </div>
          )}
        </div>
        {sel && !picking && (
          <div className="ed-draftside-bar">
            <button
              className="btn btn-primary btn-sm"
              disabled={disabled}
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => {
                onInsertText(sel);
                setSel('');
              }}
              data-testid="ed-draft-insert"
            >
              <CornerDownLeft size={13} /> Insérer dans l’écrit
            </button>
          </div>
        )}
        {picking && (
          <div className="ed-book-overlay anim-fade">
            <DraftPicker
              exclude={currentDraftId}
              currentId={meta.id}
              onCancel={() => setPicking(false)}
              onPick={(id) => {
                setPicking(false);
                if (id !== meta.id) onPickDraft(id);
              }}
            />
          </div>
        )}
      </div>
    </div>
  );
}
