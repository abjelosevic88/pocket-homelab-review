import { useRef, useState } from 'react'
import { api, upload, V1 } from '../lib/api'
import { useApp } from '../lib/app-context'
import type { ReferenceFile, Review } from '../lib/types'
import { ago, fmtBytes, fmtDateTime, plural } from '../lib/format'
import { Field, useToast } from './ui'
import { Icon } from './icons'

// Reference files: guidelines, checklists, templates — helper files that go
// with a review. Read alongside the document; no revisions, no comments, no compare.

/** Types the browser shows in place (the server sends everything else as a download). */
const VIEWABLE = new Set(['application/pdf', 'image/png', 'image/jpeg', 'image/gif', 'image/webp', 'text/plain', 'text/markdown', 'text/csv'])
export const refUrl = (r: ReferenceFile, download = false) => `${V1}/reviews/${r.review_id}/references/${r.id}/file${download ? '?download=1' : ''}`
export const canAddReferences = (review: Review) => review.my_role !== 'observer' && review.status !== 'cancelled'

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
        : <><b>Drop guidelines, checklists or templates</b><span className="muted">{hint || 'any kind of file · or click to choose'}</span></>}
      <input ref={input} type="file" multiple hidden onChange={e => { if (e.target.files?.length) onPick([...e.target.files]); e.target.value = '' }} />
    </div>
  )
}

/** The review's reference materials (the Reference button next to Download and Report). */
export function References({ review, reload }: { review: Review; reload: () => void }) {
  const { user } = useApp()
  const { toast } = useToast()
  const [busy, setBusy] = useState(false)
  const [progress, setProgress] = useState(0)
  const [editing, setEditing] = useState<number | null>(null)
  const input = useRef<HTMLInputElement>(null)
  const canAdd = canAddReferences(review)
  const refs = review.references ?? []
  const full = refs.length >= 30
  const canChange = (r: ReferenceFile) => review.status !== 'cancelled' && (review.my_role === 'owner' || review.my_role === 'approver' || (r.uploaded_by === user?.id && canAdd))

  // picked or dropped files go up right away; a note can be added afterwards (pencil)
  const add = async (files: File[]) => {
    if (!files.length || busy) return
    const room = 30 - refs.length
    if (files.length > room) { toast(`Only ${room} more fit (30 per review)`, 'err'); files = files.slice(0, room) }
    setBusy(true); setProgress(0)
    const n = await uploadReferences(review.id, files, '', setProgress, msg => toast(msg, 'err'))
    setBusy(false)
    if (n) toast(n === 1 ? `${files[0].name} added` : `${n} files added`)
    reload()
  }
  const remove = async (r: ReferenceFile) => {
    if (!window.confirm(`Remove ${r.filename} from this review?`)) return
    try { await api.del(`${V1}/reviews/${review.id}/references/${r.id}`); toast('Removed'); reload() } catch (e) { toast((e as Error).message, 'err') }
  }

  return (
    <div className="grid" style={{ gap: 12 }}>
      <div className="row wrap" style={{ gap: 10, alignItems: 'flex-start' }}>
        <p className="muted small hint grow" style={{ margin: 0 }}><Icon name="info" size={14} /><span>Guidelines, checklists, templates and other material to read alongside the document. They are not under review: no revisions, no comments, no compare.</span></p>
        {canAdd && <button type="button" className="btn primary" disabled={busy || full} onClick={() => input.current?.click()}><Icon name="plus" size={15} />Add files</button>}
        <input ref={input} type="file" multiple hidden onChange={e => { const f = [...(e.target.files ?? [])]; e.target.value = ''; add(f) }} />
      </div>
      {!canAdd && <div className="callout small">{review.status === 'cancelled' ? 'The review is cancelled; reopen it to change its reference materials.' : 'As an observer you can open and download these; the owner, approvers and reviewers add them.'}</div>}
      {busy && <div className="bar"><span className="fill" style={{ width: `${Math.round(progress * 100)}%` }} /></div>}
      {refs.length === 0 && !canAdd && <p className="muted small">No reference materials for this review.</p>}
      {refs.length > 0 && (
        <ul className="ref-list">
          {refs.map(r => {
            if (editing === r.id) return <li key={r.id}><EditReference r={r} onClose={() => setEditing(null)} onDone={() => { setEditing(null); reload() }} /></li>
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
                <div className="ref-actions">
                  <a className="btn ghost icon-only sm" href={refUrl(r, true)} download={r.filename} title="Download" aria-label={`Download ${r.filename}`}><Icon name="download" size={15} /></a>
                  {canChange(r) && <>
                    <button type="button" className="btn ghost icon-only sm" onClick={() => setEditing(r.id)} title="Rename or add a note" aria-label={`Rename ${r.filename}`}><Icon name="edit" size={15} /></button>
                    <button type="button" className="btn ghost icon-only sm danger-text" onClick={() => remove(r)} title="Remove" aria-label={`Remove ${r.filename}`}><Icon name="trash" size={15} /></button>
                  </>}
                </div>
              </li>
            )
          })}
        </ul>
      )}
      {canAdd && !full && <FilesDrop files={[]} onPick={add} disabled={busy} hint={busy ? `adding… ${Math.round(progress * 100)}%` : 'any kind of file · or click to choose · they are added right away'} />}
    </div>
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
    <form onSubmit={save} className="grid grow" style={{ gap: 10 }}>
        <Field label="Name"><input value={f.filename} onChange={e => setF({ ...f, filename: e.target.value })} required maxLength={200} autoFocus /></Field>
        <Field label="Note" help="Optional"><textarea rows={2} value={f.note} onChange={e => setF({ ...f, note: e.target.value })} maxLength={1000} /></Field>
        <div className="form-actions"><button type="button" className="btn sm" onClick={onClose}>Cancel</button><button type="submit" className="btn primary sm">Save</button></div>
    </form>
  )
}
