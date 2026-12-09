// "HW review status" Confluence macro (UI Kit).
//
// Drop it on any page (a published review report, a project page, a design-review meeting
// page) to show the CURRENT review status of a Jira issue. Unlike the published report,
// which is a snapshot, the macro re-runs the review every time the page is viewed, on the
// issue's latest attachments and the latest "Derating policy" / parts library pages.
//
// The backend resolver ("getMacroData" in src/index.js) does the work as the viewing user.
// The macro never writes anything.
//
// UI Kit only renders components exported by @forge/react (no <div>, <table>, etc.).
import React, { useEffect, useState } from 'react';
import ForgeReconciler, {
  Badge,
  Button,
  CheckboxGroup,
  DynamicTable,
  Heading,
  Inline,
  Label,
  Link,
  Lozenge,
  SectionMessage,
  Spinner,
  Stack,
  Strong,
  Text,
  Textfield,
  useConfig,
} from '@forge/react';
import { invoke } from '@forge/bridge';
import { HEADROOM_STATE, REVISION_VERDICT, SEVERITY_APPEARANCE, Verdict } from './shared.jsx';

/** Options of the "Show" checkboxes; values match MACRO_SECTIONS in src/panel.js. */
const SECTION_OPTIONS = [
  { label: 'Open critical and major findings', value: 'findings' },
  { label: 'Design headroom (Iout, Vin, ambient)', value: 'headroom' },
  { label: 'Biggest loss', value: 'losses' },
  { label: 'BOM revision comparison', value: 'revision' },
  { label: 'Bench test result', value: 'tests' },
];

/**
 * Classic macro configuration panel (opened with the pencil icon while editing the page).
 * Only the components and props listed for classic config work here; values are saved
 * automatically when the panel closes and are read back with useConfig().
 */
const Config = () => (
  <>
    <Label labelFor="issueKey">Jira issue</Label>
    <Textfield name="issueKey" placeholder="e.g. PLAT-123 (blank: the issue this page links to)" />
    <Label labelFor="sections">Show</Label>
    <CheckboxGroup name="sections" options={SECTION_OPTIONS} defaultValue={SECTION_OPTIONS.map((o) => o.value)} />
  </>
);

/** "14:32 UTC" from an ISO timestamp (the reader's locale is unknown to the backend). */
const timeOf = (iso) => (iso ? `${iso.slice(11, 16)} UTC` : '');

/** Open critical/major findings, with the qualified replacement from the parts library in Fix. */
function Findings({ findings }) {
  if (!findings.rows.length) {
    return <Text>No critical or major findings{findings.minor ? ` (${findings.minor} minor, close to their limits)` : ''}.</Text>;
  }
  const head = {
    cells: [
      { key: 'sev', content: 'Severity', width: 12 },
      { key: 'ref', content: 'Ref / part', width: 24 },
      { key: 'check', content: 'Check', width: 12 },
      { key: 'values', content: 'Stress → rating', width: 22 },
      { key: 'fix', content: 'Fix', width: 30 },
    ],
  };
  const rows = findings.rows.map((f, i) => ({
    key: `f-${i}`,
    cells: [
      { key: 'sev', content: <Lozenge appearance={SEVERITY_APPEARANCE[f.severity] ?? 'default'}>{f.severity}</Lozenge> },
      { key: 'ref', content: f.ref },
      { key: 'check', content: f.check },
      { key: 'values', content: f.values || '—' },
      { key: 'fix', content: f.fix || '—' },
    ],
  }));
  return (
    <Stack space="space.050">
      <DynamicTable head={head} rows={rows} />
      {findings.more > 0 && <Text size="small">…and {findings.more} more critical or major findings on the issue.</Text>}
    </Stack>
  );
}

/** Headroom table: where each operating condition makes the first part reach its derating limit. */
function Headroom({ headroom }) {
  const head = {
    cells: [
      { key: 'label', content: 'Condition', width: 26 },
      { key: 'spec', content: 'Spec', width: 12 },
      { key: 'limit', content: 'First limit at', width: 16 },
      { key: 'who', content: 'Limiting part', width: 18 },
      { key: 'margin', content: 'Margin', width: 12 },
      { key: 'state', content: '', width: 16 },
    ],
  };
  const rows = headroom.rows.map((r) => {
    const [appearance, word] = HEADROOM_STATE[r.state];
    return {
      key: r.key,
      cells: [
        { key: 'label', content: r.label },
        { key: 'spec', content: r.spec },
        { key: 'limit', content: r.limit },
        { key: 'who', content: r.who },
        { key: 'margin', content: r.margin },
        { key: 'state', content: <Lozenge appearance={appearance}>{word}</Lozenge> },
      ],
    };
  });
  return (
    <Stack space="space.050">
      <DynamicTable head={head} rows={rows} />
      {headroom.overAtSpec.length > 0 && <Text size="small">Already over the limit at the spec point: {headroom.overAtSpec.join(', ')}.</Text>}
    </Stack>
  );
}

/** A section that failed or has nothing to show explains itself in one line. */
function SectionNote({ section }) {
  return <Text size="small">{section.error ? `Could not compute: ${section.error}` : section.empty}</Text>;
}

/** Small heading above each optional section. */
const Title = ({ children }) => <Heading size="xsmall">{children}</Heading>;

function Status({ data }) {
  const r = data.review;
  const issueLink = (
    <Link href={`/browse/${data.issueKey}`} openNewTab>
      {data.issueKey}
    </Link>
  );
  return (
    <Stack space="space.150">
      <Text size="small">
        Live HW review of {issueLink}
        {data.summary ? `: ${data.summary}` : ''}
      </Text>
      {!r && <Text>No BOM is attached to {data.issueKey} yet. Attach a BOM export (.csv) to the issue and reload this page.</Text>}
      {r?.error && (
        <SectionMessage appearance="error" title="Design review failed">
          <Text>{r.error}</Text>
        </SectionMessage>
      )}
      {r && !r.error && (
        <>
          <Verdict section={r} />
          <Text size="small">
            {r.componentCount} parts from {r.source} · derating: {r.profile}
            {r.efficiencyMin != null ? ` · model efficiency ≥ ${r.efficiencyMin.toFixed(1)} %` : ''}
          </Text>
          {(r.policy || r.library || data.spec) && (
            <Text size="small">
              {data.spec && (
                <>
                  Requirements: <Link href={data.spec.url} openNewTab>{data.spec.title}</Link>.{' '}
                </>
              )}
              {r.policy && (
                <>
                  Derating limits: <Link href={r.policy.url} openNewTab>{r.policy.title}</Link>.{' '}
                </>
              )}
              {r.library && (
                <>
                  Ratings and replacements: <Link href={r.library.url} openNewTab>{r.library.title}</Link>.
                </>
              )}
            </Text>
          )}
        </>
      )}
      {data.findings && <Findings findings={data.findings} />}
      {data.headroom && (
        <Stack space="space.075">
          <Title>Headroom</Title>
          {data.headroom.rows ? <Headroom headroom={data.headroom} /> : <SectionNote section={data.headroom} />}
        </Stack>
      )}
      {data.losses && (
        <Stack space="space.075">
          <Title>Losses</Title>
          {data.losses.headline ? (
            <Text>
              {data.losses.headline.label ? (
                <>
                  <Strong>{data.losses.headline.label}</Strong> is {data.losses.headline.share} % of the {data.losses.headline.total} loss at Vin{' '}
                  {data.losses.headline.vin} (η {data.losses.headline.efficiency.toFixed(1)} %). Biggest lever: {data.losses.headline.lever}.
                </>
              ) : (
                `${data.losses.headline.total} loss at Vin ${data.losses.headline.vin}.`
              )}
            </Text>
          ) : (
            <SectionNote section={data.losses} />
          )}
        </Stack>
      )}
      {data.revision && (
        <Stack space="space.075">
          <Title>BOM revisions</Title>
          {data.revision.verdict ? (
            <Inline space="space.100" alignBlock="center" shouldWrap>
              <Lozenge appearance={REVISION_VERDICT[data.revision.verdict][0]} isBold>
                {REVISION_VERDICT[data.revision.verdict][1]}
              </Lozenge>
              <Text>
                {data.revision.before.label} → {data.revision.after.label}: <Badge appearance="added">{data.revision.tally.resolved}</Badge> resolved{' '}
                <Badge appearance="removed">{data.revision.tally.new + data.revision.tally.regressed}</Badge> new or worse{' '}
                <Badge>{data.revision.tally.open + data.revision.tally.improved}</Badge> still open
              </Text>
            </Inline>
          ) : (
            <SectionNote section={data.revision} />
          )}
        </Stack>
      )}
      {data.tests && (
        <Stack space="space.075">
          <Title>Bench test</Title>
          {data.tests.status ? (
            <Stack space="space.050">
              <Verdict section={data.tests} />
              <Text size="small">
                {data.tests.pointCount} operating points from {data.tests.source}
                {data.tests.efficiencyMin != null ? ` · measured efficiency ≥ ${data.tests.efficiencyMin.toFixed(1)} %` : ''}
              </Text>
            </Stack>
          ) : (
            <SectionNote section={data.tests} />
          )}
        </Stack>
      )}
    </Stack>
  );
}

const App = () => {
  // Classic config: undefined until the macro is configured (or while it loads); defaults apply.
  const config = useConfig();
  const [data, setData] = useState(null);
  const [loading, setLoading] = useState(true);

  const load = async () => {
    setLoading(true);
    try {
      setData(await invoke('getMacroData', { config: config ?? {} }));
    } catch (e) {
      setData({ error: e.message ?? String(e) });
    } finally {
      setLoading(false);
    }
  };

  // Re-run whenever the configuration changes (the issue key or the sections to show).
  useEffect(() => {
    load();
  }, [config?.issueKey, JSON.stringify(config?.sections ?? null)]);

  if (loading && !data) {
    return (
      <Inline space="space.100" alignBlock="center">
        <Spinner size="medium" />
        <Text>Running the HW design review…</Text>
      </Inline>
    );
  }
  if (data?.needsConfig) {
    return (
      <SectionMessage appearance="warning" title="Which Jira issue?">
        {data.error && <Text>{data.error}</Text>}
        <Text>
          This page does not link to a Jira issue the macro can open. While editing the page, select the macro, click the pencil icon and
          enter the issue key (for example PLAT-123).
        </Text>
      </SectionMessage>
    );
  }
  if (data?.error) {
    return (
      <SectionMessage appearance="error" title="HW review status is not available">
        <Text>{data.error}</Text>
      </SectionMessage>
    );
  }
  return (
    <Stack space="space.150">
      <Status data={data} />
      <Inline space="space.100" alignBlock="center" spread="space-between">
        <Text size="small">
          Checked live at {timeOf(data.generatedAt)} from the issue’s current attachments. Ask the <Strong>HW Design Review</Strong> agent in
          Rovo to publish a full report.
        </Text>
        <Button appearance="subtle" onClick={load} isDisabled={loading}>
          {loading ? 'Running…' : 'Re-run'}
        </Button>
      </Inline>
    </Stack>
  );
};

ForgeReconciler.render(
  <React.StrictMode>
    <App />
  </React.StrictMode>,
);
ForgeReconciler.addConfig(<Config />);
