// "HW Review" Jira issue panel (UI Kit).
//
// The panel asks the backend resolver ("getPanelData" in src/index.js) to run the design
// review and the bench-test check on the issue's CSV attachments, then shows the verdicts,
// the findings and an efficiency-vs-load chart. The only thing it writes is the sample design
// (after the user confirms it in a dialog); publishing reports and filing sub-tasks / bugs
// stays with the Rovo agent, which asks for confirmation.
//
// UI Kit only renders components exported by @forge/react (no <div>, <table>, etc.).
import React, { useEffect, useState } from 'react';
import ForgeReconciler, {
  Badge,
  Box,
  Button,
  ButtonGroup,
  Checkbox,
  DynamicTable,
  EmptyState,
  Inline,
  LineChart,
  HorizontalStackBarChart,
  Link,
  List,
  ListItem,
  LoadingButton,
  Lozenge,
  Modal,
  ModalBody,
  ModalFooter,
  ModalHeader,
  ModalTitle,
  ModalTransition,
  Select,
  StackBarChart,
  SectionMessage,
  Spinner,
  Stack,
  Strong,
  Tab,
  TabList,
  TabPanel,
  Tabs,
  Text,
} from '@forge/react';
import { events, invoke } from '@forge/bridge';
import { HEADROOM_STATE, REVISION_VERDICT, SEVERITY_APPEARANCE, Verdict } from './shared.jsx';

/** Findings table shared by both tabs. */
function FindingsTable({ findings, omitted, refHeader, valuesHeader }) {
  const head = {
    cells: [
      { key: 'sev', content: 'Severity', width: 11 },
      { key: 'ref', content: refHeader, width: 20 },
      { key: 'check', content: 'Check', width: 11 },
      { key: 'values', content: valuesHeader, width: 18 },
      { key: 'verdict', content: 'Finding', width: 20 },
      { key: 'fix', content: 'Fix', width: 20 },
    ],
  };
  const rows = findings.map((f, i) => ({
    key: `f-${i}`,
    cells: [
      { key: 'sev', content: <Lozenge appearance={SEVERITY_APPEARANCE[f.severity] ?? 'default'}>{f.severity}</Lozenge> },
      { key: 'ref', content: f.ref },
      { key: 'check', content: f.check },
      { key: 'values', content: f.values || '—' },
      { key: 'verdict', content: f.verdict || f.message },
      { key: 'fix', content: f.fix || '—' },
    ],
  }));
  return (
    <Stack space="space.050">
      <DynamicTable head={head} rows={rows} rowsPerPage={6} emptyView="No findings: every check passed." />
      {omitted > 0 && <Text size="small">…and {omitted} more in the full report (ask the HW Design Review agent to publish it).</Text>}
    </Stack>
  );
}

/** Up to five engine warnings (missing roles, inferred ratings, unreadable spec page…). */
function Warnings({ warnings }) {
  if (!warnings?.length) return null;
  return (
    <SectionMessage appearance="warning" title="Check the inputs">
      {warnings.map((w, i) => (
        <Text key={i}>{w}</Text>
      ))}
    </SectionMessage>
  );
}

/**
 * "Try with a sample design": shown on an issue without a BOM. A dialog says exactly what will
 * be added, lets the user skip the Confluence pages or pick their space, and only then calls the
 * backend (createSampleDesign), which adds the parameters, the three CSV files and the pages.
 */
function SampleDesign({ onDone }) {
  const [open, setOpen] = useState(false);
  const [withPages, setWithPages] = useState(true);
  const [spaces, setSpaces] = useState(null);
  const [space, setSpace] = useState(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(null);

  // Load the spaces the first time the dialog opens; the first one is preselected.
  const openDialog = async () => {
    setError(null);
    setOpen(true);
    if (spaces) return;
    try {
      const r = await invoke('listSpaces');
      const list = (r.spaces ?? []).map((sp) => ({ label: `${sp.name} (${sp.key})`, value: sp.key }));
      setSpaces(list);
      setSpace(list[0] ?? null);
    } catch {
      setSpaces([]);
    }
  };

  const add = async () => {
    setBusy(true);
    setError(null);
    try {
      // Without any visible space the pages are skipped rather than failing the whole action.
      const pages = withPages && spaces?.length !== 0;
      const r = await invoke('createSampleDesign', { createPages: pages, spaceKey: pages ? space?.value : undefined });
      if (r?.error) {
        setError(r.error);
      } else {
        setOpen(false);
        onDone(r);
      }
    } catch (e) {
      setError(e.message ?? String(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Stack space="space.150">
      <EmptyState
        header="No BOM on this issue"
        description="Attach a BOM export (.csv with a Designator column) to run the design review, or see the app at work on a sample design first."
      />
      <Inline alignInline="center">
        <Button appearance="primary" onClick={openDialog}>
          Try with a sample design
        </Button>
      </Inline>
      {error && !open && (
        <SectionMessage appearance="error" title="The sample design was not added">
          <Text>{error}</Text>
        </SectionMessage>
      )}
      <ModalTransition>
        {open && (
          <Modal onClose={() => setOpen(false)} width="medium">
            <ModalHeader>
              <ModalTitle>Try HW Review on a sample design</ModalTitle>
            </ModalHeader>
            <ModalBody>
              <Stack space="space.150">
                <Text>A 24 V → 5 V / 6 A synchronous buck stage with two board revisions. This adds to the issue:</Text>
                <List type="unordered">
                  <ListItem>
                    <Text>the design parameters (Vin, Vout, Iout, fsw, ambient, efficiency, ripple), appended to the description, only if it has none</Text>
                  </ListItem>
                  <ListItem>
                    <Text>three CSV attachments: BOM rev A, bench measurements of rev A, BOM rev B</Text>
                  </ListItem>
                </List>
                <Checkbox
                  isChecked={withPages}
                  onChange={() => setWithPages((v) => !v)}
                  label="Also create the sample “Derating policy” and “Approved parts library” pages in Confluence (skipped if pages with these titles exist)"
                />
                {withPages && spaces && spaces.length > 0 && (
                  <Select options={spaces} value={space} onChange={(o) => setSpace(o)} placeholder="Confluence space" />
                )}
                {withPages && spaces && spaces.length === 0 && <Text size="small">No Confluence space is available to you; the pages will be skipped.</Text>}
                {error && (
                  <SectionMessage appearance="error">
                    <Text>{error}</Text>
                  </SectionMessage>
                )}
              </Stack>
            </ModalBody>
            <ModalFooter>
              <Button appearance="subtle" onClick={() => setOpen(false)}>
                Cancel
              </Button>
              <LoadingButton appearance="primary" isLoading={busy} onClick={add}>
                Add sample design
              </LoadingButton>
            </ModalFooter>
          </Modal>
        )}
      </ModalTransition>
    </Stack>
  );
}

function ReviewTab({ review, onSample }) {
  if (!review) return <SampleDesign onDone={onSample} />;
  if (review.error) return <SectionMessage appearance="error" title="Design review failed"><Text>{review.error}</Text></SectionMessage>;
  return (
    <Stack space="space.150">
      <Verdict section={review} />
      <Text size="small">
        {review.componentCount} parts from {review.source} · derating: {review.profile}
        {review.efficiencyMin != null ? ` · model efficiency ≥ ${review.efficiencyMin.toFixed(1)} %` : ''}
        {review.rippleOut ? ` · output ripple ${review.rippleOut}` : ''}
      </Text>
      {review.library && (
        <Text size="small">
          Ratings and replacements from <Link href={review.library.url} openNewTab>{review.library.title}</Link>
          {review.replacementCount > 0 ? ` · ${review.replacementCount} failing part(s) have a qualified replacement (see Fix)` : ''}
        </Text>
      )}
      {review.policy && (
        <Text size="small">
          Derating limits from <Link href={review.policy.url} openNewTab>{review.policy.title}</Link>
          {review.policy.changes.length ? ` · ${review.policy.changes.length} limit(s) differ from the built-in profile: ${review.policy.changes.slice(0, 4).join('; ')}${review.policy.changes.length > 4 ? '; …' : ''}` : ' · same limits as the built-in profile'}
        </Text>
      )}
      {review.inferredCount > 0 && (
        <SectionMessage appearance="information">
          <Text>
            Ratings of <Strong>{String(review.inferredCount)}</Strong> parts were inferred from descriptions or package sizes. Verify
            critical ones against the datasheets.
          </Text>
        </SectionMessage>
      )}
      <FindingsTable findings={review.findings} omitted={review.omitted} refHeader="Ref / part" valuesHeader="Stress → rating" />
      <Warnings warnings={review.warnings} />
    </Stack>
  );
}

/**
 * "Losses" tab: where the power-stage losses go (per part and mechanism) at both Vin corners,
 * and how they scale with load at the worst corner. Answers "what do I change to gain efficiency?".
 */
function LossTab({ losses }) {
  if (!losses) return <EmptyState header="No BOM on this issue" description="Attach a BOM export to see the loss breakdown." />;
  if (losses.error) return <SectionMessage appearance="error" title="Loss breakdown failed"><Text>{losses.error}</Text></SectionMessage>;
  if (losses.empty) return <EmptyState header="No loss model for this design" description={losses.empty} />;
  const h = losses.headline;
  const head = {
    cells: [
      { key: 'label', content: 'Loss', width: 34 },
      ...losses.corners.map((c, i) => ({ key: `c${i}`, content: c.name, width: 22 })),
      { key: 'share', content: `Share at ${h.vin}`, width: 22 },
    ],
  };
  const rows = losses.rows.map((r) => ({
    key: r.key,
    cells: [{ key: 'label', content: r.label }, ...r.values.map((v, i) => ({ key: `c${i}`, content: v })), { key: 'share', content: r.share }],
  }));
  rows.push({
    key: 'total',
    cells: [
      { key: 'label', content: <Strong>Total</Strong> },
      ...losses.corners.map((c, i) => ({ key: `c${i}`, content: <Strong>{`${c.total} · η ${c.efficiency.toFixed(1)} %`}</Strong> })),
      { key: 'share', content: '100 %' },
    ],
  });
  return (
    <Stack space="space.150">
      {h.label && (
        <SectionMessage appearance="information" title={`${h.label}: ${h.share} % of the ${h.total} loss at Vin ${h.vin}`}>
          <Text>Biggest lever: {h.lever}.</Text>
        </SectionMessage>
      )}
      <DynamicTable head={head} rows={rows} />
      <HorizontalStackBarChart
        data={losses.cornerChart}
        xAccessor="x"
        yAccessor="w"
        colorAccessor="loss"
        height={220}
        title="Where the watts go (W)"
        subtitle="Model losses at the two input-voltage corners, full load"
      />
      {losses.loadChart.length > 0 && (
        <StackBarChart
          data={losses.loadChart}
          xAccessor="x"
          yAccessor="w"
          colorAccessor="loss"
          height={300}
          title={`Losses vs load at Vin ${h.vin} (W)`}
          subtitle="Conduction falls with load squared and switching with load; gate drive and snubber losses stay"
        />
      )}
      <Text size="small">Model efficiency vs load: {losses.loadEfficiency}</Text>
      {losses.notes.map((n, i) => (
        <Text key={i} size="small">
          {n}
        </Text>
      ))}
    </Stack>
  );
}

/**
 * "Headroom" tab: where each operating condition (load, input voltage, ambient) makes the
 * first part reach its derating limit, plus a chart of the most stressed parts for the
 * variable picked with the buttons above it.
 */
function HeadroomTab({ headroom }) {
  const [picked, setPicked] = useState(null);
  if (!headroom) return <EmptyState header="No BOM on this issue" description="Attach a BOM export to see the design headroom." />;
  if (headroom.error) return <SectionMessage appearance="error" title="Headroom analysis failed"><Text>{headroom.error}</Text></SectionMessage>;
  if (headroom.empty) return <EmptyState header="No headroom for this design" description={headroom.empty} />;
  const key = picked ?? headroom.defaultChart;
  const chart = headroom.charts[key];
  const head = {
    cells: [
      { key: 'label', content: 'Condition', width: 24 },
      { key: 'spec', content: 'Spec', width: 12 },
      { key: 'limit', content: 'First limit at', width: 15 },
      { key: 'who', content: 'Limiting part', width: 19 },
      { key: 'margin', content: 'Margin', width: 13 },
      { key: 'state', content: '', width: 17 },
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
    <Stack space="space.150">
      <Text size="small">
        Each condition was swept on its own with the full review re-run at every point. 100 % = a part exactly at its derating limit.
        {headroom.mostSensitive ? ` Tightest: ${headroom.mostSensitive}.` : ''}
      </Text>
      <DynamicTable head={head} rows={rows} />
      {headroom.overAtSpec.length > 0 && (
        <SectionMessage appearance="warning">
          <Text>
            Already over the derating limit at the spec point: <Strong>{headroom.overAtSpec.join(', ')}</Strong>. Fix these first (see Design
            review); they do not set the headroom.
          </Text>
        </SectionMessage>
      )}
      <ButtonGroup label="Pick the swept condition">
        {headroom.rows.map((r) => (
          <Button key={r.key} appearance={r.key === key ? 'primary' : 'default'} onClick={() => setPicked(r.key)}>
            {r.label}
          </Button>
        ))}
      </ButtonGroup>
      {chart && chart.data.length > 1 && (
        <LineChart
          data={chart.data}
          xAccessor={0}
          yAccessor={1}
          colorAccessor={2}
          colorPalette={chart.palette}
          height={280}
          title={`Load vs ${chart.label.toLowerCase()} (% of derating limit)`}
          subtitle="Most stressed parts that depend on this condition; the grey line is the derating limit"
        />
      )}
      <Warnings warnings={headroom.warnings} />
    </Stack>
  );
}

/** Revision change -> Lozenge appearance (regressions red, fixes green). */
const CHANGE_APPEARANCE = { new: 'removed', regressed: 'removed', open: 'moved', improved: 'inprogress', resolved: 'success' };

function RevisionTab({ revision }) {
  if (!revision) {
    return (
      <EmptyState
        header="One BOM revision on this issue"
        description="Attach the next BOM export (for example power-bom-revB.csv) to see which findings it resolves and whether it adds new ones."
      />
    );
  }
  if (revision.error) return <SectionMessage appearance="error" title="Revision comparison failed"><Text>{revision.error}</Text></SectionMessage>;
  const t = revision.tally;
  const [appearance, text] = REVISION_VERDICT[revision.verdict];
  const b = revision.before;
  const a = revision.after;
  const findingsHead = {
    cells: [
      { key: 'change', content: 'Change', width: 13 },
      { key: 'ref', content: 'Ref', width: 13 },
      { key: 'check', content: 'Check', width: 11 },
      { key: 'before', content: 'Before', width: 24 },
      { key: 'after', content: 'After', width: 24 },
      { key: 'subtask', content: 'Sub-task', width: 15 },
    ],
  };
  const findingRows = revision.findings.map((f, i) => ({
    key: `r-${i}`,
    cells: [
      { key: 'change', content: <Lozenge appearance={CHANGE_APPEARANCE[f.change] ?? 'default'}>{f.change}</Lozenge> },
      { key: 'ref', content: f.ref },
      { key: 'check', content: f.check },
      { key: 'before', content: f.before },
      { key: 'after', content: f.after },
      { key: 'subtask', content: f.subtask || '—' },
    ],
  }));
  const bomHead = {
    cells: [
      { key: 'type', content: 'Change', width: 12 },
      { key: 'ref', content: 'Ref', width: 14 },
      { key: 'before', content: 'Before', width: 24 },
      { key: 'after', content: 'After', width: 24 },
      { key: 'what', content: 'What changed', width: 26 },
    ],
  };
  const bomRows = revision.bomChanges.map((c, i) => ({
    key: `b-${i}`,
    cells: [
      { key: 'type', content: c.type },
      { key: 'ref', content: c.ref },
      { key: 'before', content: c.before },
      { key: 'after', content: c.after },
      { key: 'what', content: c.what || '—' },
    ],
  }));
  return (
    <Stack space="space.150">
      <Inline space="space.100" alignBlock="center" shouldWrap>
        <Lozenge appearance={appearance} isBold>
          {text}
        </Lozenge>
        <Text>
          <Badge appearance="added">{t.resolved}</Badge> resolved <Badge appearance="removed">{t.new + t.regressed}</Badge> new or worse{' '}
          <Badge>{t.open + t.improved}</Badge> still open
        </Text>
      </Inline>
      <Text size="small">
        {b.label} → {a.label} · critical {b.counts.critical} → {a.counts.critical} · major {b.counts.major} → {a.counts.major}
        {b.efficiencyMin != null && a.efficiencyMin != null ? ` · model efficiency ${b.efficiencyMin.toFixed(1)} % → ${a.efficiencyMin.toFixed(1)} %` : ''}
      </Text>
      <DynamicTable head={findingsHead} rows={findingRows} rowsPerPage={8} emptyView="Neither revision has findings." />
      <Text>
        <Strong>BOM changes</Strong> ({revision.unchanged} designators unchanged)
      </Text>
      <DynamicTable head={bomHead} rows={bomRows} rowsPerPage={8} emptyView="The two BOMs are identical." />
    </Stack>
  );
}

function TestTab({ tests }) {
  if (!tests) {
    return <EmptyState header="No bench data on this issue" description="Attach a measurement CSV (Vin, Iin, Vout, Iout, Ripple, T_xx columns) to check it against the requirements." />;
  }
  if (tests.error) return <SectionMessage appearance="error" title="Bench test check failed"><Text>{tests.error}</Text></SectionMessage>;
  const facts = [
    `${tests.pointCount} operating points from ${tests.source}`,
    tests.efficiencyMin != null ? `efficiency ≥ ${tests.efficiencyMin.toFixed(1)} %` : null,
    tests.rippleMax ? `ripple ≤ ${tests.rippleMax}` : null,
    tests.tempWorst != null ? `hottest part ${tests.tempWorst} °C at max ambient` : null,
  ].filter(Boolean);
  return (
    <Stack space="space.150">
      <Verdict section={tests} />
      <Text size="small">{facts.join(' · ')}</Text>
      {tests.chart.length > 1 && (
        <LineChart
          data={tests.chart}
          xAccessor={0}
          yAccessor={1}
          colorAccessor={2}
          colorPalette={tests.chartPalette}
          height={280}
          title="Efficiency vs load (%)"
          subtitle={
            tests.modelGap
              ? `Measured vs loss model; worst gap ${tests.modelGap.points} pt at ${tests.modelGap.at}`
              : 'Measured efficiency per input voltage'
          }
        />
      )}
      <FindingsTable findings={tests.findings} omitted={tests.omitted} refHeader="Where" valuesHeader="Measured → limit" />
      <Warnings warnings={tests.warnings} />
    </Stack>
  );
}

const App = () => {
  const [data, setData] = useState(null);
  const [loading, setLoading] = useState(true);
  // Result of "Try with a sample design", shown once above the tabs.
  const [notice, setNotice] = useState(null);

  // Run (or re-run) both checks through the resolver.
  const load = async () => {
    setLoading(true);
    try {
      setData(await invoke('getPanelData'));
    } catch (e) {
      setData({ error: e.message ?? String(e) });
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    load();
    // Re-run when the issue changes (for example a new CSV is attached).
    const sub = events.on('JIRA_ISSUE_CHANGED', () => load());
    return () => {
      sub.then((s) => s.unsubscribe());
    };
  }, []);

  if (loading && !data) {
    return (
      <Inline space="space.100" alignBlock="center">
        <Spinner size="medium" />
        <Text>Running the design review…</Text>
      </Inline>
    );
  }
  if (data?.error) {
    return (
      <SectionMessage appearance="error" title="HW Review could not run">
        <Text>{data.error}</Text>
      </SectionMessage>
    );
  }

  // After the sample design was added: say what happened, then show the fresh results.
  const onSample = (r) => {
    setNotice(r);
    load();
  };
  const noticeText = notice
    ? [
        notice.attached.length ? `Attached ${notice.attached.join(', ')}.` : 'The sample files were already attached.',
        notice.description,
        notice.pages.length ? `Confluence: ${notice.pages.map((p) => `${p.title} (${p.status})`).join(', ')}.` : '',
      ]
        .filter(Boolean)
        .join(' ')
    : '';
  const sampleNotice = notice && (
    <SectionMessage appearance="success" title="Sample design added">
      <Text>{noticeText}</Text>
      <Text>Explore the tabs below, or ask the HW Design Review agent in Rovo: “Did rev B fix the review findings?”</Text>
    </SectionMessage>
  );

  // A completely empty issue: just the invitation to try the sample, no empty tabs.
  if (!data.review && !data.tests) {
    return (
      <Stack space="space.200">
        {sampleNotice}
        <SampleDesign onDone={onSample} />
      </Stack>
    );
  }

  return (
    <Stack space="space.200">
      {sampleNotice}
      <Inline space="space.100" alignBlock="center" spread="space-between">
        <Text size="small">
          {data.spec ? (
            <>
              Requirements from <Link href={data.spec.url} openNewTab>{data.spec.title}</Link> and the issue description
            </>
          ) : (
            'Requirements from the issue description'
          )}
        </Text>
        <Button appearance="subtle" onClick={load} isDisabled={loading}>
          {loading ? 'Running…' : 'Re-run'}
        </Button>
      </Inline>
      <Tabs id="hw-review-tabs">
        <TabList>
          <Tab>Design review</Tab>
          <Tab>Losses</Tab>
          <Tab>Headroom</Tab>
          <Tab>Revisions</Tab>
          <Tab>Bench test</Tab>
        </TabList>
        <TabPanel>
          <Box paddingBlock="space.150">
            <ReviewTab review={data.review} onSample={onSample} />
          </Box>
        </TabPanel>
        <TabPanel>
          <Box paddingBlock="space.150">
            <LossTab losses={data.losses} />
          </Box>
        </TabPanel>
        <TabPanel>
          <Box paddingBlock="space.150">
            <HeadroomTab headroom={data.headroom} />
          </Box>
        </TabPanel>
        <TabPanel>
          <Box paddingBlock="space.150">
            <RevisionTab revision={data.revision} />
          </Box>
        </TabPanel>
        <TabPanel>
          <Box paddingBlock="space.150">
            <TestTab tests={data.tests} />
          </Box>
        </TabPanel>
      </Tabs>
      <Text size="small">
        Publishing the report and filing sub-tasks or bugs is done by the <Strong>HW Design Review</Strong> agent in Rovo chat.
      </Text>
    </Stack>
  );
};

ForgeReconciler.render(
  <React.StrictMode>
    <App />
  </React.StrictMode>,
);
