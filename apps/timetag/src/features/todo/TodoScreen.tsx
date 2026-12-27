'use client';

import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { TodoItem } from '@/domain/todo.types';
import { selectCompletedTodos, selectOpenTodos } from '@/domain/todo.selectors';
import type { TodoUndoHandle } from '@/store/task.store';
import { CheckIcon } from '@/shared/icons';
import styles from './TodoScreen.module.css';
import { todoText } from './todoResources';
import { MAX_STRING_LENGTH } from '@/domain/sync-contract/index.cjs';

type SessionState = { draft: string; completedOpen: boolean; scrollTop: number };
type Props = {
  todos: readonly TodoItem[];
  language: string;
  session: SessionState;
  onSessionChange: (value: Partial<SessionState>) => void;
  addTodo: (title: string) => TodoItem | null;
  renameTodo: (id: string, title: string, expectedUpdatedAt: string) => boolean;
  setTodoCompleted: (id: string, completed: boolean) => TodoUndoHandle | null;
  deleteTodo: (id: string) => TodoUndoHandle | null;
  onToast: (message: string, action?: { label: string; emphasis?: 'primary' | 'quiet'; onClick: () => void; isAvailable: () => boolean }) => void;
};

export function TodoScreen({ todos, language, session, onSessionChange, addTodo, renameTodo, setTodoCompleted, deleteTodo, onToast }: Props) {
  const copy = todoText(language);
  const inputRef = useRef<HTMLInputElement>(null);
  const editInputRef = useRef<HTMLInputElement>(null);
  const checkboxRefs = useRef(new Map<string, HTMLButtonElement>());
  const titleRefs = useRef(new Map<string, HTMLButtonElement>());
  const moreRefs = useRef(new Map<string, HTMLButtonElement>());
  const pendingFocusRef = useRef<{ id: string; control: 'title' | 'more' } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [editError, setEditError] = useState<string | null>(null);
  const [menuId, setMenuId] = useState<string | null>(null);
  const [editing, setEditing] = useState<TodoItem | null>(null);
  const [editDraft, setEditDraft] = useState('');
  const [announcement, setAnnouncement] = useState('');
  const open = selectOpenTodos(todos);
  const completed = selectCompletedTodos(todos);

  const menuRef = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    if (!menuId || !menuRef.current) return;
    menuRef.current.scrollIntoView({ block: 'nearest', inline: 'nearest', behavior: 'auto' });
    menuRef.current.querySelector<HTMLButtonElement>('[role="menuitem"]')?.focus({ preventScroll: true });
  }, [menuId]);
  const restoreRowFocus = (id: string, control: 'title' | 'more') => {
    pendingFocusRef.current = { id, control };
    requestAnimationFrame(() => {
      const request = pendingFocusRef.current;
      if (!request) return;
      const target = request.control === 'title' ? titleRefs.current.get(request.id) : moreRefs.current.get(request.id);
      if (target?.isConnected) {
        pendingFocusRef.current = null;
        target.focus({ preventScroll: true });
      }
    });
  };
  useEffect(() => {
    if (!menuId) return;
    const onPointerDown = (event: PointerEvent) => {
      if (menuRef.current?.contains(event.target as Node) || moreRefs.current.get(menuId)?.contains(event.target as Node)) return;
      setMenuId(null);
    };
    document.addEventListener('pointerdown', onPointerDown, true);
    return () => document.removeEventListener('pointerdown', onPointerDown, true);
  }, [menuId]);
  const changeDraft = (value: string) => onSessionChange({ draft: value });
  const announce = (message: string) => { setAnnouncement(''); requestAnimationFrame(() => setAnnouncement(message)); };
  const focusAfterRowChange = (item: TodoItem) => {
    const index = open.findIndex((candidate) => candidate.id === item.id);
    const next = open[index + 1] ?? open[index - 1];
    requestAnimationFrame(() => (next ? checkboxRefs.current.get(next.id) : inputRef.current)?.focus({ preventScroll: true }));
  };
  const withUndo = (message: string, handle: TodoUndoHandle | null, onUndo?: () => void) => {
    if (!handle) return;
    onToast(message, { label: copy.undo, emphasis: 'primary', isAvailable: handle.isAvailable, onClick: () => { if (handle.undo()) { announce(copy.restoredToast); onUndo?.(); } } });
  };
  const submit = (event: React.FormEvent) => {
    event.preventDefault();
    const title = session.draft.trim();
    if (title.length > MAX_STRING_LENGTH) { setError(copy.tooLong.replace('{{max}}', String(MAX_STRING_LENGTH))); inputRef.current?.focus(); return; }
    if (!title || !addTodo(title)) { setError(copy.blank); inputRef.current?.focus(); return; }
    changeDraft(''); setError(null); announce(title); inputRef.current?.focus();
  };
  const toggle = (item: TodoItem) => {
    const completing = item.completedAt === null;
    const handle = setTodoCompleted(item.id, completing);
    if (!handle) return;
    if (completing) withUndo(copy.completedToast, handle, () => requestAnimationFrame(() => checkboxRefs.current.get(item.id)?.focus({ preventScroll: true }))); else announce(copy.restoredToast);
    setMenuId(null);
    if (completing) focusAfterRowChange(item);
    else requestAnimationFrame(() => checkboxRefs.current.get(item.id)?.focus({ preventScroll: true }));
  };
  const beginEdit = (item: TodoItem, origin: 'title' | 'more') => { setMenuId(null); pendingFocusRef.current = { id: item.id, control: origin }; setEditing(item); setEditDraft(item.title); setEditError(null); };
  const saveEdit = () => {
    if (!editing) return;
    const title = editDraft.trim();
    if (!title) return;
    if (title.length > MAX_STRING_LENGTH) { setEditError(copy.tooLong.replace('{{max}}', String(MAX_STRING_LENGTH))); editInputRef.current?.focus(); return; }
    if (title !== editing.title && !renameTodo(editing.id, title, editing.updatedAt)) {
      setEditError(copy.conflict);
      return;
    }
    setEditing(null); setEditError(null); announce(copy.renamedToast);
    if (pendingFocusRef.current) restoreRowFocus(pendingFocusRef.current.id, pendingFocusRef.current.control);
  };
  const remove = (item: TodoItem) => {
    setMenuId(null);
    const handle = deleteTodo(item.id);
    if (!handle) return;
    withUndo(copy.deleted, handle, () => requestAnimationFrame(() => checkboxRefs.current.get(item.id)?.focus({ preventScroll: true })));
    focusAfterRowChange(item);
  };
  const todoRow = (item: TodoItem) => {
    const editId = 'todo-edit-' + item.id;
    const toggleLabel = copy.toggle.replace('{{title}}', item.title).replace('{{state}}', item.completedAt === null ? copy.done : copy.open);
    return <li key={item.id} className={styles.row} data-completed={item.completedAt !== null || undefined}>
      <button ref={(node) => { if (node) checkboxRefs.current.set(item.id, node); else checkboxRefs.current.delete(item.id); }} type="button" role="checkbox" aria-checked={item.completedAt !== null} className={styles.check} data-checked={item.completedAt !== null || undefined} aria-label={toggleLabel} onClick={() => toggle(item)}><CheckIcon size="sm" aria-hidden /></button>
      {editing?.id === item.id ? (
        <form className={styles.rename} onSubmit={(event) => { event.preventDefault(); saveEdit(); }} onKeyDown={(event) => { if (event.key === 'Escape') { event.preventDefault(); const focus = pendingFocusRef.current; setEditing(null); setEditError(null); if (focus) restoreRowFocus(focus.id, focus.control); } }}>
          <label className={styles.live} htmlFor={editId}>{copy.editLabel.replace('{{title}}', item.title)}</label>
          <input id={editId} ref={editInputRef} autoFocus value={editDraft} aria-invalid={editError ? 'true' : undefined} aria-describedby={editError ? `${editId}-error` : undefined} onChange={(event) => { setEditDraft(event.target.value); if (editError) setEditError(null); }} />
          {editError && <p id={`${editId}-error`} className={styles.error} role="alert">{editError}</p>}
          <button type="submit">{copy.save}</button><button type="button" onClick={() => { const focus = pendingFocusRef.current; setEditing(null); setEditError(null); if (focus) restoreRowFocus(focus.id, focus.control); }}>{copy.cancel}</button>
        </form>
      ) : <button ref={(node) => { if (node) titleRefs.current.set(item.id, node); else titleRefs.current.delete(item.id); }} type="button" className={styles.title} onClick={() => beginEdit(item, 'title')}>{item.title}</button>}
      {editing?.id !== item.id && (
        <div className={styles.actions}>
          <button ref={(node) => { if (node) moreRefs.current.set(item.id, node); else moreRefs.current.delete(item.id); }} type="button" className={styles.more} aria-label={copy.actions.replace('{{title}}', item.title)} aria-expanded={menuId === item.id} onClick={() => setMenuId((value) => value === item.id ? null : item.id)}>⋯</button>
          {menuId === item.id && <div ref={menuRef} className={styles.menu} role="menu" onBlur={() => requestAnimationFrame(() => { if (menuRef.current && !menuRef.current.contains(document.activeElement)) setMenuId(null); })} onKeyDown={(event) => {
            if (event.key === 'Escape') { event.preventDefault(); setMenuId(null); restoreRowFocus(item.id, 'more'); return; }
            if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
              event.preventDefault();
              const buttons = [...(menuRef.current?.querySelectorAll<HTMLButtonElement>('[role="menuitem"]') ?? [])];
              const index = buttons.indexOf(document.activeElement as HTMLButtonElement);
              buttons[(index + (event.key === 'ArrowDown' ? 1 : buttons.length - 1)) % buttons.length]?.focus();
            }
          }}>
            <button type="button" role="menuitem" onClick={() => beginEdit(item, 'more')}>{copy.rename}</button>
            {item.completedAt ? <button type="button" role="menuitem" onClick={() => toggle(item)}>{copy.restore}</button> : null}
            <button type="button" role="menuitem" onClick={() => remove(item)}>{copy.remove}</button>
          </div>}
        </div>
      )}
    </li>;
  };

  return <main className={styles.screen} aria-label={copy.navigation}>
    <div className={styles.header}><h1>{copy.navigation}</h1></div>
    <form className={styles.addForm} onSubmit={submit}>
      <label className={styles.live} htmlFor="todo-title">{copy.addLabel}</label>
      <input id="todo-title" ref={inputRef} value={session.draft} placeholder={copy.addPlaceholder} aria-invalid={error ? 'true' : undefined} aria-describedby={error ? 'todo-error' : undefined} onChange={(event) => { changeDraft(event.target.value); if (error) setError(null); }} />
      <button className={styles.primary} type="submit">{copy.add}</button>
      {error && <p id="todo-error" className={styles.error} role="alert">{error}</p>}
    </form>
    {open.length ? <><h2 className={styles.openHeading}>{copy.openHeading} · {open.length}</h2><ul className={styles.list} aria-label={copy.openList}>{open.map(todoRow)}</ul></> : <div className={styles.empty}><strong>{todos.length ? copy.allDone : copy.empty}</strong><span>{todos.length ? copy.allDoneDescription : copy.emptyDescription}</span></div>}
    {completed.length > 0 && <details className={styles.completed} open={session.completedOpen} onToggle={(event) => onSessionChange({ completedOpen: event.currentTarget.open })}><summary>{copy.completedCount.replace('{{count}}', String(completed.length))}</summary><ul className={styles.list} aria-label={copy.completedList}>{completed.map(todoRow)}</ul></details>}
    <p className={styles.live} role="status" aria-live="polite">{announcement}</p>
  </main>;
}
