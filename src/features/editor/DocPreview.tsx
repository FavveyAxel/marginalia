// Aperçu en lecture seule d'un écrit (.docx lu en modèle de blocs) : panneau « Versions » et
// contenu « Écrit » du panneau latéral (DraftPane). Mise en forme simple (titres, gras, italique,
// souligné, citations, listes) ; notes de bas de page numérotées et listées après le texte.
import type { Block, DocModel, Inline } from './docx';
import './versions.css';

export function DocPreview({ model, notes = false }: { model: DocModel; notes?: boolean }) {
  if (!model.blocks.length) return <p className="ver-empty-doc">Document vide.</p>;
  const num = new Map(model.noteOrder.map((id, i) => [id, i + 1]));
  const shownNotes = notes ? model.noteOrder.filter((id) => model.notes.get(id)?.length) : [];
  return (
    <>
      {model.blocks.map((b, i) => (
        <PreviewBlock key={i} b={b} num={notes ? num : null} />
      ))}
      {shownNotes.length > 0 && (
        <div className="ver-notes">
          {shownNotes.map((id) => (
            <div key={id} className="ver-note-item">
              <span className="ver-note-num">{num.get(id)}.</span>
              <span>
                {model.notes.get(id)!.map((para, i) => (
                  <span key={i}>
                    {i > 0 && <br />}
                    <Inlines list={para} num={null} />
                  </span>
                ))}
              </span>
            </div>
          ))}
        </div>
      )}
    </>
  );
}

function Inlines({ list, num }: { list: Inline[]; num: Map<string, number> | null }) {
  return (
    <>
      {list.map((x, i) =>
        x.t === 'text' ? (
          <span key={i} style={{ fontWeight: x.b ? 600 : undefined, fontStyle: x.i ? 'italic' : undefined, textDecoration: x.u ? 'underline' : undefined }}>
            {x.text}
          </span>
        ) : x.t === 'br' ? (
          <br key={i} />
        ) : (
          <sup key={i} className="ver-note">
            {num?.get(x.id) ?? '*'}
          </sup>
        ),
      )}
    </>
  );
}

function PreviewBlock({ b, num }: { b: Block; num: Map<string, number> | null }) {
  const content = b.inlines.length ? <Inlines list={b.inlines} num={num} /> : null;
  switch (b.kind) {
    case 'title':
      return <h1 className="ver-p-title">{content}</h1>;
    case 'h1':
      return <h2>{content}</h2>;
    case 'h2':
      return <h3>{content}</h3>;
    case 'h3':
    case 'h4':
      return <h4>{content}</h4>;
    case 'quote':
      return <blockquote>{content}</blockquote>;
    case 'li':
      return <p className="ver-li" style={{ paddingLeft: 18 + (b.level ?? 0) * 18 }}>{content}</p>;
    default:
      return <p>{content ?? ' '}</p>;
  }
}
