import { useRef, useState } from 'react'
import { api, upload, V1 } from '../lib/api'
import { useApp } from '../lib/app-context'
import type { ReferenceFile, Review } from '../lib/types'
import { ago, fmtBytes, fmtDateTime, plural } from '../lib/format'
import { Field, MenuButton, Modal, useToast } from './ui'
import { Icon } from './icons'

// Reference files: guidelines, checklists, templates — helper files that go
// with a review. Read alongside the document; no revisions, no comments, no compare.

/** Types the browser shows in place (the server sends everything else as a download). */
const VIEWABLE = new Set(['application/pdf', 'image/png', 'image/jpeg', 'image/gif', 'image/webp', 'text/plain', 'text/markdown', 'text/csv'])
export const refUrl = (r: ReferenceFile, download = false) => `${V1}/reviews/${r.review_id}/references/${r.id}/file${download ? '?download=1' : ''}`
export const canAddReferences = (review: Review) => (review.my_role === 'owner' || review.my_role === 'approver') && review.status !== 'cancelled'

function fileIcon(mime: string) {
  if (mime.startsWith('image/')) return 'image'
  if (mime.startsWith('text/')) return 'note'
  if (mime.includes('sheet') || mime.includes('excel') || mime === 'text/csv') return 'grid'
  return 'file'
}

/** Upload several reference files one after another; returns how many made it. */
export async function uploadReferences(rid: number, files: File[], note: string, onProgress?: (p: number) => void, onError?: (msg: string) => void): Promise<number> {
  let ok = 0
  for (let i = 0; i < files.length; i++) {
    try {
      await upload<ReferenceFile>(`${V1}/reviews/${rid}/references`, { file: files[i], note }, p => onProgress?.((i + p) / files.length))
      ok++
    } catch (e) { onError?.(`${files[i].name}: ${(e as Error).message}`) }
  }
  return ok
}

/** Drop any files here, or click to choose (several at once). */
export function FilesDrop({ files, onPick, disabled, hint }: { files: File[]; onPick: (f: File[]) => void; disabled?: boolean; hint?: string }) {
  const [drag, setDrag] = useState(false)
  const input = useRef<HTMLInputElement>(null)
  return (
    <div className={`dropzone compact ${drag ? 'over' : ''} ${files.length ? 'has' : ''} ${disabled ? 'disabled' : ''}`} role="button" tabIndex={0}
      onClick={() => !disabled && input.current?.click()} onKeyDown={e => { if ((e.key === 'Enter' || e.key === ' ') && !disabled) { e.preventDefault(); input.current?.click() } }}
      onDragOver={e => { e.preventDefault(); if (!disabled) setDrag(true) }} onDragLeave={() => setDrag(false)}
      onDrop={e => { e.preventDefault(); setDrag(false); if (!disabled && e.dataTransfer.files.length) onPick([...e.dataTransfer.files]) }}>
      <span className="drop-ico" aria-hidden><Icon name="paperclip" size={20} /></span>
      {files.length ? <><b>{files.length === 1 ? files[0].name : plural(files.length, 'file')}</b><span className="muted">{fmtBytes(files.reduce((n, f) => n + f.size, 0))} · click or drop to change</span></>
        : <><b>Drop guidelines, checklists or other files</b><span className="muted">{hint || 'any kind of file · or click to choose'}</span></>}
      <input ref={input} type="file" multiple hidden onChange={e => { if (e.target.files?.length) onPick([...e.target.files]); e.target.value = '' }} />
    </div>
  )
}

/** The review's "Files" tab. */
export function References({ review, reload }: { review: Review; reload: () => void }) {
  const { user } = useApp()
  const { toast } = useToast()
  const [files, setFiles] = useState<File[]>([])
  const [note, setNote] = useState('')
  const [busy, setBusy] = useState(false)
  const [progress, setProgress] = useState(0)
  const [editing, setEditing] = useState<ReferenceFile | null>(null)
  const canAdd = canAddReferences(review)
  const refs = review.references ?? []
  const canChange = (r: ReferenceFile) => review.status !== 'cancelled' && (review.my_role === 'owner' || (r.uploaded_by === user?.id && canAdd))

  const save = async () => {
    setBusy(true); setProgress(0)
    const n = await uploadReferences(review.id, files, note.trim(), setProgress, msg => toast(msg, 'err'))
    setBusy(false)
    if (n) toast(n === 1 ? 'File added' : `${n} files added`)
    setFiles([]); setNote(''); reload()
  }
  const remove = async (r: ReferenceFile) => {
    if (!window.confirm(`Remove ${r.filename} from this review?`)) return
    try { await api.del(`${V1}/reviews/${review.id}/references/${r.id}`); toast('Removed'); reload() } catch (e) { toast((e as Error).message, 'err') }
  }

  return (
    <>
      <p className="muted small hint"><Icon name="info" size={14} /><span>Guidelines, checklists and other helper files for this review. They are read alongside the document, not reviewed: no revisions, no comments, no compare.</span></p>
      {refs.length === 0 && <p className="muted small">{canAdd ? 'No reference files yet.' : 'No reference files.'}</p>}
      {refs.length > 0 && (
        <ul className="ref-list">
          {refs.map(r => {
            const viewable = VIEWABLE.has(r.mime)
            return (
              <li key={r.id}>
                <span className="ref-ico"><Icon name={fileIcon(r.mime)} size={18} /></span>
                <div className="grow" style={{ minWidth: 0 }}>
                  <a className="ref-name" href={refUrl(r, !viewable)} target={viewable ? '_blank' : undefined} rel="noreferrer" download={viewable ? undefined : r.filename}
                    title={viewable ? `Open ${r.filename}` : `Download ${r.filename}`}>{r.filename}</a>
                  <div className="muted small" title={fmtDateTime(r.created_at)}>{fmtBytes(r.size)} · {r.uploader_name || 'Someone'} · {ago(r.created_at)}</div>
                  {r.note && <div className="small ref-note">{r.note}</div>}
                </div>
                <a className="btn ghost icon-only sm" href={refUrl(r, true)} download={r.filename} title="Download" aria-label={`Download ${r.filename}`}><Icon name="download" size={15} /></a>
                {canChange(r) && (
                  <MenuButton label="More" className="btn ghost icon-only sm" align="right" width={180} items={[
                    { label: 'Rename or edit note…', icon: 'edit', onSelect: () => setEditing(r) },
                    { label: 'Remove', icon: 'trash', danger: true, onSelect: () => remove(r) },
                  ]}><Icon name="more" size={15} /></MenuButton>
                )}
              </li>
            )
          })}
        </ul>
      )}
      {canAdd && refs.length < 30 && (
        <div className="grid mt" style={{ gap: 10 }}>
          <FilesDrop files={files} onPick={setFiles} disabled={busy} />
          {files.length > 0 && <>
            <Field label="Note" help="Optional — e.g. “Use this checklist for section 4”."><input value={note} onChange={e => setNote(e.target.value)} maxLength={1000} disabled={busy} /></Field>
            {busy && <div className="bar"><span className="fill" style={{ width: `${Math.round(progress * 100)}%` }} /></div>}
            <div className="form-actions"><button type="button" className="btn" disabled={busy} onClick={() => { setFiles([]); setNote('') }}>Clear</button>
              <button type="button" className="btn primary" disabled={busy} onClick={save}><Icon name="upload" size={14} />{busy ? `Adding… ${Math.round(progress * 100)}%` : files.length === 1 ? 'Add file' : `Add ${files.length} files`}</button></div>
          </>}
        </div>
      )}
      {editing && <EditReference r={editing} onClose={() => setEditing(null)} onDone={() => { setEditing(null); reload() }} />}
    </>
  )
}

function EditReference({ r, onClose, onDone }: { r: ReferenceFile; onClose: () => void; onDone: () => void }) {
  const { toast } = useToast()
  const [f, setF] = useState({ filename: r.filename, note: r.note })
  const save = async (e: React.FormEvent) => {
    e.preventDefault()
    try { await api.put(`${V1}/reviews/${r.review_id}/references/${r.id}`, f); toast('Saved'); onDone() } catch (e) { toast((e as Error).message, 'err') }
  }
  return (
    <Modal title="Reference file" onClose={onClose}>
      <form onSubmit={save} className="grid" style={{ gap: 12 }}>
        <Field label="Name"><input value={f.filename} onChange={e => setF({ ...f, filename: e.target.value })} required maxLength={200} autoFocus /></Field>
        <Field label="Note" help="Optional"><textarea rows={3} value={f.note} onChange={e => setF({ ...f, note: e.target.value })} maxLength={1000} /></Field>
        <div className="form-actions"><button type="button" className="btn" onClick={onClose}>Cancel</button><button type="submit" className="btn primary">Save</button></div>
      </form>
    </Modal>
  )
}
