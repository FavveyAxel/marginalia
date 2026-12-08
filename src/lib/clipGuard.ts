// Presse-papiers et espaces chiffrés : ce qui est copié pendant qu'un espace chiffré est ouvert ne doit
// pas lui survivre. On signale seulement au processus principal QU'une copie a eu lieu (jamais son
// contenu) ; il garde l'empreinte du presse-papiers et le vide au verrouillage (ou à la fermeture) s'il
// la contient encore. La clé de secours (élément [data-key], bouton « Copier ») est signalée à part :
// effacée aussi après une minute, et à la fermeture de la fenêtre qui l'affiche.
import { host } from './platform';
import { useStore } from './store';

const spaceOpen = () => useStore.getState().unlockedSpaces.length > 0;
const mark = (kind: 'space' | 'secret') => void host.clipboardGuard?.mark(kind).catch(() => undefined);

/** Clé de secours copiée (bouton « Copier » des fenêtres qui l'affichent). */
export const secretCopied = () => mark('secret');
/** Fenêtre de la clé de secours fermée : la clé copiée quitte le presse-papiers (si elle y est encore). */
export const secretDone = () => void host.clipboardGuard?.wipe('secret').catch(() => undefined);

let installed = false;
export function installClipGuard(): void {
  if (installed || !host.clipboardGuard || typeof document === 'undefined') return;
  installed = true;
  // Copier / couper (clavier, menu Édition, menus contextuels) : le presse-papiers est écrit juste après
  // l'événement ; le signal part au tour suivant.
  const onCopy = (e: Event) => {
    const sel = document.getSelection();
    const node = sel?.anchorNode ?? null;
    const at = node instanceof Element ? node : (node?.parentElement ?? null);
    const target = e.target instanceof Element ? e.target : null;
    const secret = !!(at?.closest('[data-key]') || target?.closest('[data-key]'));
    if (!secret && !spaceOpen()) return;
    setTimeout(() => mark(secret ? 'secret' : 'space'), 0);
  };
  document.addEventListener('copy', onCopy, true);
  document.addEventListener('cut', onCopy, true);
  // Copies faites par l'app (boutons « Copier » des lecteurs, des extraits…).
  const C = typeof Clipboard !== 'undefined' ? Clipboard.prototype : null;
  if (C) {
    const writeText = C.writeText;
    const write = C.write;
    if (writeText)
      C.writeText = async function (this: Clipboard, text: string) {
        const open = spaceOpen();
        await writeText.call(this, text);
        if (open || spaceOpen()) mark('space');
      };
    if (write)
      C.write = async function (this: Clipboard, items: ClipboardItems) {
        const open = spaceOpen();
        await write.call(this, items);
        if (open || spaceOpen()) mark('space');
      };
  }
}
