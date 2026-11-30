import { useLayoutEffect, useId, useRef } from 'react';

export function ConfirmDialog({ title, children, confirm, cancel, onCancel, onConfirm }: {
  title: string; children: string; confirm: string; cancel: string; onCancel(): void; onConfirm(): void;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const id = useId();
  useLayoutEffect(() => {
    const dialog = ref.current!;
    dialog.showModal();
    return () => dialog.close();
  }, []);
  return <dialog ref={ref} className="ff-confirm" aria-labelledby={id} aria-describedby={id + '-detail'}
    onCancel={event => { event.preventDefault(); onCancel(); }}>
    <h2 id={id}>{title}</h2><p id={id + '-detail'}>{children}</p>
    <div className="ff-actions">
      <button type="button" autoFocus onClick={onCancel}>{cancel}</button>
      <button type="button" className="ff-primary" onClick={onConfirm}>{confirm}</button>
    </div>
  </dialog>;
}
