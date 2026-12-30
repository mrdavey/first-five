import { useEffect, useMemo, useRef, useState } from 'react';
import type { RefObject } from 'react';
import {
  evidenceBundle, verifyEvidenceBundle, type RunRecord, canonicalJson, exampleRunRequest,
  exampleTestSpec, gameUrlSchema, parsePortableJson, portableBounds, portableDefaults,
  portableId, portableRunInput, portableAssignmentSchema, ENGINE_VERSION, testDigest, testSpecSchema,
  type PortableAssignment, type RunInput, type RunRequest, type TestSpec,
} from '../contracts/index.ts';
import { formatRunTime } from './metrics.ts';

const pretty = (value: unknown) => JSON.stringify(value, null, 2) + '\n';

type PreviewProps = { name: string; data: unknown; label: string };

export function ExportPreview(props: PreviewProps) {
  return <details>
    <summary>Preview {props.label} <span>JSON</span></summary>
    <Download {...props} />
  </details>;
}

export function ResultsExport({ run }: { run: RunRecord }) {
  const [open, setOpen] = useState(false);
  const [result, setResult] = useState<ReturnType<typeof evidenceBundle>>();
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    if (!open || failed || result) return;
    let stale = false;
    void Promise.resolve().then(() => verifyEvidenceBundle(evidenceBundle(run))).then(bundle => {
      if (!stale) setResult(bundle);
    }).catch(() => { if (!stale) setFailed(true); });
    return () => { stale = true; };
  }, [open, run, result, failed]);
  return <details onToggle={event => setOpen(event.currentTarget.open)}>
    <summary>Preview results <span>JSON</span></summary>
    {result ? <Download name={run.id + '-results.json'} label="results" data={result} />
      : <p role="status">{failed ? 'The evidence could not be verified for export.' : 'Checking evidence…'}</p>}
  </details>;
}

function Download({ name, data, label }: PreviewProps) {
  const contents = pretty(data);
  function download() {
    const url = URL.createObjectURL(new Blob([contents], { type: 'application/json' }));
    const anchor = document.createElement('a');
    anchor.href = url;
    anchor.download = name;
    anchor.click();
    setTimeout(() => URL.revokeObjectURL(url), 1_000);
  }
  return <div className="ff-stack">
    <p>{name} · {new TextEncoder().encode(contents).length.toLocaleString()} bytes · No media</p>
    <pre className="ff-json" tabIndex={0}>{contents}</pre>
    <div className="ff-actions"><button type="button" onClick={download}>Download {label}</button></div>
  </div>;
}

function parseTest(text: string): TestSpec {
  const parse = testSpecSchema.safeParse(parsePortableJson(text));
  if (parse.success) return parse.data;
  const issue = parse.error.issues[0]!;
  throw Error((issue.path.join('.') || 'TestSpec') + ' · ' + issue.message);
}

function editedTest(original: TestSpec, text: string) {
  try {
    const test = parseTest(text);
    if (test.testId === original.testId && canonicalJson(test) !== canonicalJson(original)) {
      test.revision = Math.max(test.revision, original.revision + 1);
      if (!Number.isSafeInteger(test.revision)) throw Error('Choose a new test ID. This revision cannot be increased.');
    }
    return { test };
  } catch (error) {
    return { error: error instanceof Error ? error.message : 'Invalid test JSON.' };
  }
}

const budgets = [
  ['scoredAttempts', 'Plays per condition'], ['maxAttemptMs', 'Play time (ms)'], ['maxStartupMs', 'Startup (ms)'],
  ['maxDecisionsPerAttempt', 'Decisions'], ['maxInputsPerAttempt', 'Inputs'],
] as const;

interface SetupProps {
  initial?: PortableAssignment;
  urlRef: RefObject<HTMLInputElement | null>;
  gameUrl: string;
  onUrl: (url: string) => void;
  onStart: (input: RunInput) => void;
  decisions: boolean;
}

export function PortableTest({ initial, urlRef, gameUrl, onUrl, onStart, decisions }: SetupProps) {
  const source = initial?.request ?? exampleRunRequest;
  const [original, setOriginal] = useState(initial?.test ?? exampleTestSpec);
  const [text, setText] = useState(() => pretty(original));
  const [importError, setImportError] = useState('');
  const [loading, setLoading] = useState(false);
  const [build, setBuild] = useState(initial?.request.build.id ?? 'local');
  const [condition, setCondition] = useState(source.alternate ? 'both' : source.conditionId === 'unaided' ? 'none' : 'hint');
  const [sharedProgress, setSharedProgress] = useState(source.sharedProgress ?? false);
  const [limits, setLimits] = useState<RunRequest['limits']>(() => ({ ...portableDefaults, ...initial?.request.limits }));
  const [permissions, setPermissions] = useState(source.permissions);
  const [rate, setRate] = useState(source.decisionIntervalMs?.toString() ?? 'off');
  const [submitted, setSubmitted] = useState(false);
  const [error, setError] = useState('');
  const [pin, setPin] = useState<{ spec: TestSpec; digest: string }>();
  const { test, error: invalid } = useMemo(() => editedTest(original, text), [text, original]);
  const budgetsPanel = useRef<HTMLDetailsElement>(null);
  const upload = useRef(0);
  const canShare = permissions.cloudText && permissions.cloudFrames;
  const paired = condition === 'both';
  const total = limits.scoredAttempts * (paired ? 2 : 1);
  const invalidUrl = !gameUrlSchema.safeParse(gameUrl).success;
  const invalidBuild = !portableId.safeParse(build).success;
  const maxBudget = (key: typeof budgets[number][0]) => paired && key === 'scoredAttempts' ? 500 : portableBounds[key];
  const badLimit = budgets.find(([key]) => {
    const n = limits[key];
    return n === undefined || !Number.isInteger(n) || n < 1 || n > maxBudget(key);
  });

  // Finish hashing before the click so Chrome can prepare its model in the user gesture.
  useEffect(() => {
    let stale = false;
    if (test) void testDigest(test).then(digest => {
      if (!stale) setPin({ spec: test, digest });
    }).catch(() => { if (!stale) setError('Could not verify the test. Open the local controller in Chrome.'); });
    return () => { stale = true; };
  }, [test]);

  async function importTest(file: File) {
    const id = ++upload.current;
    setImportError('');
    setLoading(true);
    try {
      if (file.size > 512 * 1024) throw Error('Choose a test smaller than 512 KiB.');
      const spec = parseTest(await file.text());
      if (id !== upload.current) return;
      if (initial && spec.testId === initial.test.testId && spec.revision <= initial.test.revision &&
          canonicalJson(spec) !== canonicalJson(initial.test)) {
        throw Error('Increase the revision before importing a changed test with this ID.');
      }
      setOriginal(spec);
      setText(pretty(spec));
      setCondition('none');
      setError('');
    } catch (cause) {
      if (id === upload.current) setImportError(cause instanceof Error ? cause.message : 'Could not read the test.');
    } finally {
      if (id === upload.current) setLoading(false);
    }
  }

  function submit() {
    setSubmitted(true);
    if (invalidUrl) { urlRef.current?.focus(); return; }
    if (badLimit && budgetsPanel.current) budgetsPanel.current.open = true;
    if (!test || !pin || pin.spec !== test || importError || loading || invalidBuild || badLimit) return;
    if (canShare && rate !== 'off' && !decisions) {
      setError('Decision 2 is unavailable. Turn it off or restart with a configured provider.');
      return;
    }
    const { decisionIntervalMs: _, ...base } = source;
    const result = portableAssignmentSchema.safeParse({
      test, engineVersion: ENGINE_VERSION,
      request: {
        ...base, gameUrl: gameUrl.trim(), build: { id: build, source: 'declared' }, sharedProgress,
        testDigest: pin.digest, requestId: crypto.randomUUID(), mode: test.playerBrief ? 'directed' : 'independent',
        conditionId: condition === 'hint' ? test.hint?.conditionId : 'unaided', alternate: paired,
        limits, permissions,
        player: { ...source.player, route: permissions.cloudFrames ? 'device-preferred' : 'device-only' },
        ...(canShare && rate !== 'off' && { decisionIntervalMs: Number(rate) }),
      },
    });
    if (!result.success) {
      const issue = result.error.issues[0]!;
      setError(issue.path.join('.') + ' · ' + issue.message);
      return;
    }
    onStart(portableRunInput(result.data));
  }

  return <form className="ff-stack" noValidate onSubmit={event => { event.preventDefault(); submit(); }}
    onChange={() => setError('')}>
    <label className="ff-field">Game URL
      <input ref={urlRef} type="url" value={gameUrl} required placeholder="https://your-game.example"
        aria-invalid={submitted && invalidUrl} onChange={e => onUrl(e.target.value)} />
    </label>
    {submitted && invalidUrl && <p role="alert" className="ff-error">Enter an HTTP or HTTPS game URL without credentials.</p>}
    <div className="ff-test-grid">
      <label className="ff-field">Build label
        <input value={build} maxLength={96} aria-invalid={invalidBuild} onChange={e => setBuild(e.target.value)} />
      </label>
      <label className="ff-field">Import test
        <input type="file" accept=".json,application/json" onChange={e => {
          const file = e.target.files?.[0];
          if (file) void importTest(file);
          e.target.value = '';
        }} />
      </label>
    </div>
    {invalidBuild && <p role="alert" className="ff-error">Use letters, numbers, underscores or hyphens. Begin with a letter or number.</p>}
    {loading && <p role="status">Checking the file…</p>}
    {importError && <div className="ff-notice"><p role="alert">Import failed · {importError}</p>
      <button type="button" onClick={() => setImportError('')}>Keep current test</button></div>}
    {test && <section className="ff-stack" aria-label="Test definition">
      <p className="ff-accent">{test.testId} · Revision {test.revision}{original === exampleTestSpec && text === pretty(original) ? ' · Example' : ''}</p>
      <dl className="ff-brief">
        <dt>Evaluator question</dt><dd>{test.question}</dd>
        <dt>Player instructions</dt><dd>{test.playerBrief ? 'Directed play · ' + test.playerBrief : 'Independent play · Neutral goal'}</dd>
        {test.startGate && <><dt>Start cue</dt><dd>{test.startGate}</dd></>}
        <dt>Milestones</dt><dd>{test.milestones.map(item => <p key={item.id}>{item.condition}</p>)}</dd>
        {test.hint && <><dt>Optional hint</dt><dd>{test.hint.text}
          {test.hint.afterMs === 0 ? ' · At first opportunity' : test.hint.afterMs !== undefined && ' · After ' + test.hint.afterMs + ' ms'}
          {test.hint.onMilestone && ' · At ' + test.hint.onMilestone}</dd></>}
      </dl>
    </section>}
    <details>
      <summary>Edit test <span>TestSpec v1</span></summary>
      <label className="ff-field">Test JSON
        <textarea className="ff-json" rows={12} value={text} spellCheck={false} disabled={loading}
          aria-invalid={!!invalid} onChange={e => setText(e.target.value)} />
      </label>
    </details>
    {invalid && <p role="alert" className="ff-error">{invalid}</p>}
    {test && <ExportPreview data={test} name={test.testId + '-r' + test.revision + '.json'} label="test" />}
    <label className="ff-field">Condition
      <span className="ff-select-wrap ff-study-select">
        <select className="ff-select" value={condition} onChange={e => setCondition(e.target.value)}>
          <option value="none">Unaided</option>
          {test?.hint && <><option value="hint">{test.hint.conditionId}</option>
            <option value="both">Alternate unaided and hinted plays</option></>}
        </select>
        <span className="ff-select-arrow" aria-hidden="true" />
      </span>
    </label>
    {condition !== 'none' && !test?.hint && <p role="alert">Add a hint or choose unaided.</p>}
    <details ref={budgetsPanel}>
      <summary>Play limits <span>{total} plays · {formatRunTime(limits.maxAttemptMs)} each</span></summary>
      <div className="ff-test-grid">
        {budgets.map(([key, label]) => <label key={key} className="ff-field">{label}
          <input type="number" value={limits[key] || ''} min={1} max={maxBudget(key)}
            onChange={e => setLimits({ ...limits, [key]: Number(e.target.value) })} />
          {badLimit?.[0] === key && <span role="alert" className="ff-error">Enter a whole number from 1 to {maxBudget(key)}.</span>}
        </label>)}
        <label className="ff-field">Concurrent plays
          <span className="ff-select-wrap ff-study-select">
            <select className="ff-select" value={limits.concurrency} onChange={e => setLimits({ ...limits,
              concurrency: e.target.value === 'auto' ? 'auto' : Number(e.target.value) })}>
              <option value="auto">Auto</option>
              {Array.from({ length: portableBounds.concurrency }, (_, i) => <option key={i}>{i + 1}</option>)}
            </select>
            <span className="ff-select-arrow" aria-hidden="true" />
          </span>
        </label>
      </div>
    </details>
    <p className="ff-muted">{limits.maxDecisionsPerAttempt} decisions · {limits.maxInputsPerAttempt} inputs · {formatRunTime(limits.maxStartupMs ?? portableDefaults.maxStartupMs)} startup · {source.viewport.width} × {source.viewport.height} · {source.player.style}</p>
    <label className="ff-checkbox"><input type="checkbox" checked={sharedProgress}
      onChange={e => setSharedProgress(e.target.checked)} />The game shares server progress across plays</label>
    <label className="ff-checkbox"><input type="checkbox" checked={permissions.cloudText}
      onChange={e => setPermissions({ ...permissions, cloudText: e.target.checked })} />Share gameplay text with Cloud Gemini</label>
    <label className="ff-checkbox"><input type="checkbox" checked={permissions.cloudFrames}
      onChange={e => setPermissions({ ...permissions, cloudFrames: e.target.checked })} />Share selected game frames with Cloud Gemini</label>
    {canShare && (decisions || rate !== 'off') && <label className="ff-field">Gemini Decision 2
      <span className="ff-select-wrap ff-study-select">
        <select className="ff-select" value={rate} onChange={e => setRate(e.target.value)}>
          <option value="off">Off</option><option value="500">Every 0.5 seconds</option><option value="1000">Every second</option>
        </select>
        <span className="ff-select-arrow" aria-hidden="true" />
      </span>
    </label>}
    <p className="ff-muted" role="status" id="study-sharing">{canShare
      ? rate === 'off' ? 'Cloud play can receive gameplay text and screenshots. Videos stay local.'
        : 'Decision 2 can receive a screenshot and gameplay text every ' + (rate === '500' ? '0.5 seconds' : 'second') + ' per player. Videos stay local.'
      : 'On-device play only. Cloud play needs both permissions.'} Results use local evidence.</p>
    {error && <p role="alert" className="ff-error">{error}</p>}
    <div className="ff-actions">
      <button type="submit" className="ff-primary" data-testid="playtest-button" aria-describedby="study-sharing"
        disabled={loading || !!importError || !test || pin?.spec !== test || (condition !== 'none' && !test.hint)}>Start playtest</button>
    </div>
  </form>;
}
