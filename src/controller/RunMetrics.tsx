import { useMemo, type ReactNode } from 'react';
import { timingSummary } from '../contracts/index.ts';
import type { AttemptRecord, RunLimits, RunMetrics, RunRecord } from '../contracts/index.ts';
import { formatRunTime, recordingEstimate, savedElapsedMs } from './metrics.ts';
import { measurePlay, p95 } from '../investigator/performance.ts';
import { formatDurationMs, formatStopReason } from './view-model.ts';

const stageNames = { capture: 'Screenshot', ocr: 'Text recognition', queue: 'Controller queue', generation: 'Play model',
  targetCheck: 'Target check', dispatch: 'Input and hold', checkpoint: 'Save checkpoint', recordingFlush: 'Finish recording' };
const percent = (value?: number) => value === undefined ? '—' : Math.round(value) + '%';
const memory = (value?: number) => value === undefined ? '—' :
  value < 1024 ** 3 ? Math.round(value / 1024 ** 2) + ' MiB' : (value / 1024 ** 3).toFixed(1) + ' GiB';

function Stat({ label, children }: { label: string; children: ReactNode }) {
  return <div><dt>{label}</dt><dd>{children}</dd></div>;
}

export function RunMetricsScreen({ run, metrics, live }: { run: RunRecord; metrics?: RunMetrics; live: boolean }) {
  const performance = useMemo(() => measurePlay(run), [run]);
  const estimate = recordingEstimate(run, metrics?.availableBytes);
  const records = Object.entries(metrics?.requests ?? {});
  const device = records.reduce((sum, [, c]) => sum + c.device, 0);
  const cloud = records.reduce((sum, [, c]) => sum + c.cloud, 0);
  const duration = records.reduce((sum, [, c]) => sum + c.durationMs, 0);
  const success = device + cloud;
  const decisions = metrics?.decisions;
  const compute = metrics?.recentCompute.at(-1);
  const play = useMemo(() => {
    const actions = { move: 0, drag: 0, key: 0, click: 0, scroll: 0, wait: 0 };
    const { median } = timingSummary(performance.model);
    let stale = 0;
    let fastInputs = 0;
    let ended = 0;
    let recorded = 0;
    for (const attempt of run.attempts) {
      if (attempt.outcome) ended++;
      for (const event of attempt.events) {
        recorded++;
        if (event.result === 'stale') stale++;
        if (event.result !== 'applied') continue;
        if (event.inference.source === 'device' && event.inference.playMode === 'quick-move') fastInputs++;
        actions[event.action.type]++;
      }
    }
    return { actions, ended, median, recorded, stale, fastInputs };
  }, [run.attempts, performance]);
  return <div className="ff-metrics">
    <dl className="ff-stats"><Stat label="Total run time">{formatRunTime(metrics?.elapsedMs === undefined
      ? savedElapsedMs(run) : metrics.elapsedMs)}</Stat></dl>
    <section aria-labelledby="ff-inference-heading">
      <h2 id="ff-inference-heading">Inference</h2>
      {!metrics ? <p className="ff-muted">Request counts were unavailable for this run.</p> : <>
        {metrics.partial && <p className="ff-muted">Request and compute metrics cover report retries only.</p>}
        <dl className="ff-stats">
          <Stat label="On-device replies">{device}</Stat><Stat label="Cloud replies">{cloud}</Stat>
          <Stat label="Mean reply time">{success ? formatDurationMs(duration / success) : '—'}</Stat>
          {metrics.contextRecoveries && <Stat label="Context recoveries">{metrics.contextRecoveries.visual + metrics.contextRecoveries.text}</Stat>}
        </dl>
        {decisions && <details>
          <summary>Gemini Decision 2 <span>{decisions.selected} choices</span></summary>
          <dl className="ff-stats">
            <Stat label="Sent for review">{decisions.review}</Stat>
            <Stat label="Unavailable">{decisions.unavailable}</Stat>
            <Stat label="Reported input tokens">{decisions.metered ? decisions.inputTokens.toLocaleString() : '—'}</Stat>
            <Stat label="Estimated Decision 2 cost">{decisions.metered
              ? 'US$' + (decisions.inputTokens * 0.10 / 1_000_000).toFixed(4) : '—'}</Stat>
          </dl>
          {decisions.fallbackReasons && <p>{Object.entries(decisions.fallbackReasons).map(([reason, count]) =>
            reason.replaceAll('-', ' ') + ' ' + count).join(' · ')}</p>}
          <p>Paid rate for {decisions.metered} of {decisions.selected + decisions.review + decisions.unavailable} requests with token counts. Excludes other models.</p>
        </details>}
        {metrics.timings && <details>
          <summary>Recent timings</summary>
          <dl className="ff-stats">{Object.entries(metrics.timings).map(([stage, values]) =>
            <Stat key={stage} label={stageNames[stage as keyof typeof stageNames]}>
              {formatDurationMs(p95(values)!)}
            </Stat>)}</dl>
          <p>95th percentile · Up to 120 samples per stage · {metrics.decisionTimeouts ?? 0} play timeouts</p>
        </details>}
        {records.length > 0 && <div className="ff-metric-table"><table>
          <caption>Model requests by purpose</caption>
          <thead><tr>{['Purpose', 'Device', 'Cloud', 'Failed', 'Cancelled'].map(name => <th key={name} scope="col">{name}</th>)}</tr></thead>
          <tbody>{records.map(([purpose, counts]) => <tr key={purpose}><th scope="row">{purpose.replaceAll('-', ' ')}</th>
            <td>{counts.device}</td><td>{counts.cloud}</td><td>{counts.failed}</td><td>{counts.cancelled}</td></tr>)}</tbody>
        </table></div>}
      </>}
      {!!run.planningDiagnostics?.length && <details>
        <summary>Planning diagnostics <span>{run.planningDiagnostics.length}</span></summary>
        <ol className="ff-stack ff-details">{run.planningDiagnostics.map(batch => <li key={batch.startedAt}>
          <strong>{batch.count === 1 ? 'Round ' + batch.firstRound : 'Rounds ' + batch.firstRound + '–' + (batch.firstRound + batch.count - 1)}</strong>
          {' · '}{formatDurationMs(batch.durationMs)}{' · '}
          {{ recovered: 'Retry succeeded', fallback: 'Used grounded default goals', cancelled: 'Planning cancelled' }[batch.outcome]}
          {batch.requests.length > 0 && <ul>{batch.requests.map((request, i) => <li key={i}>
            {'Request ' + (i + 1)} · {request.reason} · {formatDurationMs(request.durationMs)}
          </li>)}</ul>}
        </li>)}</ol>
      </details>}
      {!run.planningDiagnostics && run.input.mode === 'progression' && !!metrics?.requests.plan?.failed &&
        <p className="ff-muted">This run saved a planning failure count only.</p>}
    </section>
    <section aria-labelledby="ff-compute-heading"><h2 id="ff-compute-heading">Compute</h2>
      {compute && metrics ? <>
        <dl className="ff-stats">
          <Stat label="Host CPU">{percent(compute.cpuPercent)}</Stat>
          <Stat label="Host memory used">{memory(compute.usedMemory)} <small>/ {memory(compute.totalMemory)}</small></Stat>
          {estimate && <Stat label="Estimated recording space remaining">{memory(estimate.remaining)} <small>/ {memory(estimate.available)} free</small></Stat>}
          {metrics.peakHostMemory !== undefined && <Stat label="Peak host memory">{memory(metrics.peakHostMemory)}</Stat>}
          <Stat label="Runner memory">{memory(compute.runnerRss)}</Stat>
        </dl>
        {metrics.recentCompute.some(sample => sample.cpuPercent !== undefined) &&
          <div className="ff-cpu-series" aria-hidden="true">{metrics.recentCompute.map((row, index) =>
            <i key={index} style={{ height: (row.cpuPercent ?? 0) + '%' }} />)}</div>}
        <p className="ff-muted">Peak host CPU {percent(metrics.peakCpuPercent)} · Peak runner memory {memory(metrics.peakRunnerRss)} · {metrics.computeSamples} samples</p>
      </> : <p className="ff-muted">{live ? 'Waiting for a host sample.' : 'Host measurements were unavailable for this run.'}</p>}
    </section>
    <section aria-labelledby="ff-play-heading"><h2 id="ff-play-heading">Play</h2>
      <dl className="ff-stats">
        <Stat label="Verified questions">{performance.questions}</Stat>
        {!live && performance.perMinute !== null && <Stat label="Verified questions per minute">{performance.perMinute.toFixed(2)}</Stat>}
        {!!performance.model.length && <Stat label="Scored model input p95">{formatDurationMs(p95(performance.model)!)}</Stat>}
        {!!performance.rule.length && <Stat label="Scored local input p95">{formatDurationMs(p95(performance.rule)!)}</Stat>}
        <Stat label="Finished attempts">{play.ended}</Stat>
        {metrics?.evidenceBytes !== undefined && <Stat label="Saved evidence">{memory(metrics.evidenceBytes)}</Stat>}
        <Stat label="Recorded inputs">{play.recorded}</Stat>
        {!!play.fastInputs && <Stat label="Inputs from fast device choices">{play.fastInputs}</Stat>}
        <Stat label="Median scored model input">{play.median === null ? '—' : formatDurationMs(play.median)}</Stat>
      </dl>
      <p className="ff-muted">{play.actions.key} key inputs · {play.actions.click} clicks · {play.actions.move} pointer moves · {play.actions.drag} drags · {play.actions.scroll} scrolls · {play.actions.wait} waits · {play.stale} stale inputs skipped</p>
      {performance.bySource.length > 0 && <details>
        <summary>Input timing by source</summary>
        <div className="ff-metric-table"><table>
          <caption>Scored play, from screenshot to first input. Review includes the initial choice.</caption>
          <thead><tr><th scope="col">Source</th><th scope="col">Samples</th>
            <th scope="col">Median</th><th scope="col">p95</th></tr></thead>
          <tbody>{performance.bySource.map(row => <tr key={row.label}>
            <th scope="row">{row.label}</th><td>{row.samples}</td>
            <td>{formatDurationMs(row.median!)}</td><td>{formatDurationMs(row.p95!)}</td>
          </tr>)}</tbody>
        </table></div>
      </details>}
      {run.input.portable && <details><summary>Play limits and stops</summary>
        <ol>{run.attempts.map(attempt => <li key={attempt.id}>
          <PlayStatus attempt={attempt} limits={run.limits} />
        </li>)}</ol>
      </details>}
      {live && <p className="ff-muted">{run.attempts.length - play.ended} active · Inputs update when an attempt is saved.</p>}
    </section>
  </div>;
}

export function PlayStatus({ attempt, limits }: { attempt: AttemptRecord; limits: RunLimits }) {
  const { trial, outcome } = attempt;
  const trace = attempt.lastInference ?? attempt.events.at(-1)?.inference;
  const provider = trace?.source === 'rule' ? 'Local rule' : trace?.playMode === 'decision'
    ? 'Gemini Decision 2 · cloud' : trace && [trace.model, trace.source].filter(Boolean).join(' · ');
  const delivered = trial?.hint?.deliveredMs;
  return <span className="ff-muted">
    {trial && <>
      {formatRunTime(trial.elapsedMs)} elapsed · {formatRunTime(Math.max(0, limits.maxAttemptMs - trial.elapsedMs))} left ·{' '}
      {Math.max(0, limits.maxDecisionsPerAttempt - attempt.decisions)} decisions left ·{' '}
      {Math.max(0, (limits.maxInputsPerAttempt ?? 1200) - trial.inputs)} inputs left ·{' '}
      {delivered !== undefined && <>Hint delivered at {formatDurationMs(delivered)} · </>}
    </>}
    {provider ?? (outcome ? 'No model reply' : trial ? 'Waiting for model' : 'Starting')}
    {outcome && <> · {formatStopReason(outcome.stopReason)}</>}
  </span>;
}
