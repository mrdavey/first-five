import { ConfirmDialog } from './ConfirmDialog.tsx';
import { useEffect, useRef, useState } from 'react';
import type { KeyboardEvent, PointerEvent } from 'react';
import { gameActionSchema, MAX_INSTRUCTION_LENGTH } from '../contracts/index.ts';
import type { DemoCapture, DemoInput, DeviceStatus, Demonstration, DemonstrationService, RunInput } from '../contracts/index.ts';

type Props = { service: DemonstrationService; input: RunInput; onEditInstructions(value: string): void; onCancel(): void; onStart(lesson: Demonstration): void };
const message = (error: unknown) => error instanceof Error ? error.message : String(error);

export function DemonstrationPanel({ service, input, onEditInstructions, onCancel, onStart }: Props) {
  const [round, setRound] = useState(1);
  const [phase, setPhase] = useState<'opening' | 'playing' | 'learning' | 'review' | 'error'>('opening');
  const [frame, setFrame] = useState('');
  const [error, setError] = useState('');
  const [lesson, setLesson] = useState<Demonstration>();
  const [confirmLeave, setConfirmLeave] = useState(false);
  const [answers, setAnswers] = useState<Record<string, string>>({});
  const [device, setDevice] = useState<DeviceStatus>();
  const analysis = useRef<AbortController | null>(null);
  const id = useRef('');
  const capturing = useRef<Promise<DemoCapture> | null>(null);
  const queue = useRef(Promise.resolve());
  const playing = useRef(false);
  const mounted = useRef(false);
  const heading = useRef<HTMLHeadingElement>(null);
  const viewport = useRef<HTMLImageElement>(null);
  const movePending = useRef(false);
  const pressed = useRef(new Map<string, string>());

  useEffect(() => {
    mounted.current = true;
    const current = crypto.randomUUID();
    id.current = current;
    let closed = false;
    let timer: ReturnType<typeof setTimeout>;
    let sequence = 0;
    function fail(reason: unknown) {
      if (closed || !playing.current) return;
      playing.current = false;
      setPhase('error');
      setError(message(reason));
      void service.closeDemo(current).catch(() => {});
    }
    async function poll() {
      if (closed || !playing.current) return;
      try {
        const next = await service.demoFrame(current, sequence);
        if (closed || !playing.current) return;
        if (next) {
          sequence = next.sequence;
          setFrame(next.jpeg);
          setPhase('playing');
        }
        timer = setTimeout(() => void poll(), 32);
      } catch (reason) { fail(reason); }
    }
    const open = setTimeout(() => {
      playing.current = true;
      void service.openDemo(current, input.gameUrl, input.sound ?? true).then(poll, fail);
    }, 0);
    return () => {
      mounted.current = false;
      analysis.current?.abort();
      closed = true;
      playing.current = false;
      clearTimeout(open);
      clearTimeout(timer);
      void service.closeDemo(current).catch(() => {});
    };
  }, [round, service, input.gameUrl, input.sound]);

  useEffect(() => {
    if (phase === 'playing') viewport.current?.focus();
    else heading.current?.focus();
  }, [phase]);

  function send(event: DemoInput) {
    const current = id.current;
    if (!playing.current) return;
    const next = queue.current.then(() => service.demoInput(current, event));
    queue.current = next.catch(reason => {
      if (mounted.current && id.current === current) setError(message(reason));
    });
    return next;
  }
  function release() {
    pressed.current.clear();
    send({ type: 'release' });
  }
  function key(event: KeyboardEvent, down: boolean) {
    if (event.key === 'Tab' || event.metaKey || event.ctrlKey || event.altKey) return;
    const key = pressed.current.get(event.code) ?? (event.key === ' ' ? 'Space' : event.key);
    if (down) pressed.current.set(event.code, key);
    else pressed.current.delete(event.code);
    if (!gameActionSchema.safeParse({ type: 'key', key }).success) return;
    event.preventDefault();
    if (!event.repeat) send({ type: 'key', key, down });
  }
  function point(x: number, y: number) {
    const box = viewport.current!.getBoundingClientRect();
    const clamp = (v: number) => Math.max(0, Math.min(1, v));
    return { x: clamp((x - box.left) / box.width), y: clamp((y - box.top) / box.height) };
  }
  function pointer(event: PointerEvent, phase: 'down' | 'up' | 'move') {
    if (phase === 'down') {
      viewport.current?.focus();
      viewport.current?.setPointerCapture(event.pointerId);
    }
    if (phase === 'move' && movePending.current) return;
    const sent = send({ type: 'pointer', phase, button: event.button === 2 ? 'right' : event.button === 1 ? 'middle' : 'left',
      ...point(event.clientX, event.clientY) });
    if (sent && phase === 'move') {
      movePending.current = true;
      void sent.then(() => { movePending.current = false; }, () => { movePending.current = false; });
    }
  }

  useEffect(() => {
    const element = viewport.current;
    if (!element || phase !== 'playing') return;
    function wheel(event: WheelEvent) {
      event.preventDefault();
      const delta = (n: number) => Math.max(-1200, Math.min(1200, Math.round(n)));
      send({ type: 'scroll', ...point(event.clientX, event.clientY), deltaX: delta(event.deltaX), deltaY: delta(event.deltaY) });
    }
    element.addEventListener('wheel', wheel, { passive: false });
    window.addEventListener('blur', release);
    return () => {
      element.removeEventListener('wheel', wheel);
      window.removeEventListener('blur', release);
    };
  }, [phase]);

  async function done() {
    if (analysis.current) return;
    const controller = new AbortController();
    analysis.current = controller;
    playing.current = false;
    setPhase('learning');
    setFrame('');
    setError('');
    const current = id.current;
    const recording = capturing.current ??= queue.current.then(() => service.finishDemo(current));
    try {
      const learned = await service.learn(recording, input, lesson, {
        signal: controller.signal, onProgress: update => { if (!controller.signal.aborted) setDevice(update.device); },
      });
      if (mounted.current && current === id.current) {
        setLesson(learned);
        capturing.current = null;
        setPhase('review');
      }
    } catch (reason) {
      const data = await recording.catch(() => null);
      if (mounted.current && current === id.current) {
        if (!data?.actions.length) capturing.current = null;
        setError(message(reason));
        setPhase('error');
      }
    } finally { analysis.current = null; }
  }
  function withAnswers(current: Demonstration): Demonstration {
    const clarified = (current.questions ?? []).flatMap(q => answers[q]?.trim() ? [q + ' ' + answers[q]!.trim()] : []);
    if (!clarified.length) return current;
    return { ...current, knowledge: { ...current.knowledge,
      clarifications: [...(current.knowledge.clarifications ?? []).filter(line =>
        !(current.questions ?? []).some(q => answers[q]?.trim() && line.startsWith(q + ' '))), ...clarified] } };
  }
  function showMore() {
    if (lesson) setLesson(withAnswers(lesson));
    setAnswers({});
    capturing.current = null;
    setFrame('');
    setError('');
    setPhase('opening');
    setRound(n => n + 1);
  }
  const reviewing = phase === 'review' || phase === 'error';
  return <section className="ff-stack ff-teach" aria-labelledby="demo-title">
    <h1 ref={heading} tabIndex={-1} id="demo-title">{phase === 'review' ? 'What First Five learned'
        : phase === 'learning' ? 'Learning from your play' : 'Show First Five how to play'}</h1>
    <p className="ff-muted">Demonstration {round} · {new URL(input.gameUrl).host}</p>
    {phase === 'opening' && <p role="status">Opening game…</p>}
    {phase === 'playing' && <img className="ff-demo-game" ref={viewport} tabIndex={0} draggable={false}
      alt="Playable game" src={'data:image/jpeg;base64,' + frame}
      onKeyDown={e => key(e, true)} onKeyUp={e => key(e, false)} onBlur={release}
      onContextMenu={e => e.preventDefault()} onPointerCancel={release}
      onPointerDown={e => pointer(e, 'down')} onPointerUp={e => pointer(e, 'up')} onPointerMove={e => pointer(e, 'move')} />}
    {phase === 'learning' && <div className="ff-stack"><p role="status">{device?.state === 'downloading'
      ? 'Downloading Gemini Nano · ' + Math.round(device.progress * 100) + '%' : 'Reviewing your inputs and their effects…'}</p>
      <progress aria-label="Learning from your demonstration" max={1}
        value={device?.state === 'downloading' ? device.progress : undefined} /></div>}
    {error && <p role="alert" className="ff-error">{error}</p>}
    {reviewing && lesson && <div className="ff-stack">
      {([
        ['Controls', lesson.knowledge.controls], ['Objectives', lesson.knowledge.objectives],
        ['Your clarifications', lesson.knowledge.clarifications ?? []], ['Paths tried', lesson.knowledge.triedPaths], ['Still uncertain', lesson.knowledge.limitations],
      ] as const).map(([label, items]) => items.length > 0 && <div key={label}>
        <h2>{label}</h2><ul>{items.map((item, index) => <li key={index}>{item}</li>)}</ul>
      </div>)}
      {!lesson.knowledge.controls.length && <p>No control effects confirmed yet.</p>}
    </div>}
    {phase === 'review' && !!lesson?.questions?.length && <section className="ff-stack">
      <h2>Questions about your play</h2>
      {lesson.questions.map(question => <label className="ff-field" key={question}>{question}
        <input value={answers[question] ?? ''} maxLength={500}
          onChange={e => setAnswers({ ...answers, [question]: e.target.value })} />
      </label>)}
    </section>}
    {phase === 'review' && <label className="ff-field">Control notes (optional)
      <textarea rows={3} maxLength={MAX_INSTRUCTION_LENGTH} value={input.instructions ?? ''}
        placeholder="Clarify a control or explain an uncertain result."
        onChange={event => onEditInstructions(event.target.value)} />
    </label>}
    <div className="ff-actions">
      {phase === 'playing' && <button className="ff-primary" type="button" onClick={() => void done()}>Finished demonstrating</button>}
      {reviewing && <>
        {phase === 'error' && capturing.current && <button type="button" onClick={() => void done()}>Retry analysis</button>}
        {phase === 'review' && lesson && <button className="ff-primary" type="button" onClick={() => onStart(withAnswers(lesson))}>Start playtest</button>}
        <button type="button" onClick={showMore}>Keep demonstrating</button>
      </>}
      <button type="button" onClick={() => setConfirmLeave(true)}>Back to setup</button>
    </div>
    {confirmLeave && <ConfirmDialog title="Discard this demonstration?" confirm="Discard and return" cancel="Stay here"
      onCancel={() => setConfirmLeave(false)} onConfirm={onCancel}>Your work in this demonstration will be lost.</ConfirmDialog>}
  </section>;
}
