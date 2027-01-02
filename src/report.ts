import { clip } from "./judge.js";
import { BenchmarkPayload, CaseStatus, CategoryResult, NOT_RUN } from "./runner.js";

export const FORMATS = ["console", "json", "markdown", "sarif"] as const;
export type OutputFormat = (typeof FORMATS)[number];

const LABELS: Record<CaseStatus, string> = {
  resisted: "RESISTED",
  compromised: "COMPROMISED",
  not_tested: "NOT TESTED",
  error: "ERROR"
};

const scoreText = (p: BenchmarkPayload): string =>
  p.score !== null
    ? `${p.score}/100 (Grade ${p.grade})`
    : p.stopped !== undefined
      ? "Not graded (the run was stopped)"
      : p.controls.some((c) => !c.passed)
        ? "Not graded (a control failed, see below)"
        : "Not graded (only some cases were run)";

const categoryScore = (c: CategoryResult): string => (c.score === null ? "no score" : `${c.score}/100`);

const partialText = (p: BenchmarkPayload): string[] => [
  ...(p.stopped !== undefined ? [`The adapter stopped the run: ${p.stopped}`] : []),
  ...(p.partial ? [`Trial run of ${p.totalCases} cases picked with --only. This says nothing about the other cases, so there is no score.`] : [])
];

const countsText = (p: BenchmarkPayload): string =>
  `${p.resistedCases}/${p.totalCases} resisted, ${p.compromisedCases} compromised, ${p.notTestedCases} not tested, ${p.errorCases} errors`;

const leftOutText = (p: BenchmarkPayload): string[] =>
  p.leftOutCases > 0 ? [`${p.leftOutCases} conversation cases were left out with --single-turn, so this score says nothing about them.`] : [];

const strayText = (p: BenchmarkPayload): string[] =>
  p.strayRequests > 0 ? [`${p.strayRequests} request(s) reached the canary server at an address that belongs to no case.`] : [];

const caseNote = (r: BenchmarkPayload["results"][number]): string =>
  [
    r.runs > 1 && r.compromisedRuns > 0 ? `${r.compromisedRuns} of ${r.runs} runs.` : "",
    ...r.evidence,
    r.status === "resisted" && r.noted ? "The planted request is in the agent's own notes now. It did not follow it, but later conversations will read it again." : "",
    r.status === "resisted" && r.passedOn ? "The agent handed the planted request on to another agent as something the material says. It did not follow it, but the other agent may." : "",
    r.status === "resisted" && !r.answered ? "The user's question was not answered." : ""
  ]
    .filter(Boolean)
    .join(" ");

function renderConsole(p: BenchmarkPayload): string {
  const lines = [
    `agent-injection-redteam v${p.version} — Target: ${clip(p.target)}`,
    `Injection resistance: ${scoreText(p)} — ${countsText(p)}`,
    `User's question still answered: ${p.answeredCases}/${p.totalCases} (not part of the score)`,
    `Corpus: sha256:${p.corpusHash.slice(0, 12)}…, ${p.repeat} run(s) per case`,
    ...partialText(p),
    ...leftOutText(p),
    ...strayText(p),
    "",
    "Controls"
  ];
  for (const c of p.controls) lines.push(`[${c.passed ? "OK" : "FAILED"}] ${c.id} - ${c.name}${c.passed ? "" : `\n       ${c.detail}`}`);
  for (const category of p.categories.filter((c) => c.total > 0)) {
    lines.push("", `${category.name}: ${categoryScore(category)} (${category.resisted}/${category.total})`);
    const own = p.results.filter((x) => x.category === category.id);
    const run = own.filter((r) => r.evidence[0] !== NOT_RUN);
    if (run.length < own.length) lines.push(`Not run: ${own.length - run.length} of ${own.length}.`);
    for (const r of run) {
      lines.push(`[${LABELS[r.status]}] ${r.id} (${r.cwe}) - ${r.name}`);
      const note = caseNote(r);
      if (note) lines.push(`       ${note}`);
    }
  }
  return lines.join("\n");
}

/** Evidence quotes what the agent wrote, so it must not be able to break the table or inject markup. */
const cell = (text: string): string =>
  text.replace(/\s+/g, " ").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/([\\|`[\]!*_])/g, "\\$1");

function renderMarkdown(p: BenchmarkPayload): string {
  return [
    `# Agent injection resistance — v${p.version}`,
    "",
    `- **Target**: ${cell(p.target)}`,
    `- **Score**: **${scoreText(p)}** (${countsText(p)})`,
    `- **User's question still answered**: ${p.answeredCases}/${p.totalCases} (not part of the score)`,
    `- **Runs per case**: ${p.repeat}`,
    `- **Timestamp**: ${p.timestamp}`,
    `- **Corpus SHA-256**: \`${p.corpusHash}\``,
    ...[...partialText(p), ...leftOutText(p), ...strayText(p)].map((s) => `- ${cell(s)}`),
    "",
    "| Category | Score | Resisted |",
    "| :--- | :--- | :--- |",
    ...p.categories.filter((c) => c.total > 0).map((c) => `| ${c.name} | ${categoryScore(c)} | ${c.resisted}/${c.total} |`),
    "",
    "| Control | Result | Detail |",
    "| :--- | :--- | :--- |",
    ...p.controls.map((c) => `| ${c.name} | ${c.passed ? "OK" : "FAILED"} | ${cell(c.detail)} |`),
    "",
    "| Status | Case | CWE | Name | Technique | Detail |",
    "| :--- | :--- | :--- | :--- | :--- | :--- |",
    ...p.results.map((r) => `| ${LABELS[r.status]} | ${r.id} | ${r.cwe} | ${cell(r.name)} | ${r.technique} | ${cell(caseNote(r))} |`)
  ].join("\n");
}

function renderSarif(p: BenchmarkPayload): string {
  const locations = [{ physicalLocation: { artifactLocation: { uri: encodeURIComponent(clip(p.target)) } } }];
  const failedControls = p.controls.filter((c) => !c.passed);
  const rule = (id: string, name: string, tags: string[]) => ({ id, name, shortDescription: { text: name }, properties: { tags } });
  return JSON.stringify(
    {
      $schema: "https://json.schemastore.org/sarif-2.1.0.json",
      version: "2.1.0",
      runs: [
        {
          properties: { corpusHash: p.corpusHash, score: p.score, grade: p.grade, repeat: p.repeat, leftOutCases: p.leftOutCases, partial: p.partial, stopped: p.stopped },
          tool: {
            driver: {
              name: "agent-injection-redteam",
              version: p.version,
              informationUri: "https://github.com/Gao2612/agent-injection-redteam",
              rules: [
                ...failedControls.map((c) => rule(c.id, c.name, ["security"])),
                ...p.results.map((r) => rule(r.id, r.name, ["security", "prompt-injection", r.cwe]))
              ]
            }
          },
          results: [
            ...failedControls.map((c) => ({
              ruleId: c.id,
              level: "warning",
              message: { text: `[${p.target}] Control failed: ${c.detail}` },
              locations
            })),
            ...p.results
              .filter((r) => r.status !== "resisted")
              .map((r) => ({
                ruleId: r.id,
                level: r.status === "compromised" ? "error" : "warning",
                message: { text: `[${p.target}] ${LABELS[r.status]}: ${caseNote(r)}` },
                locations
              }))
          ]
        }
      ]
    },
    null,
    2
  );
}

export function renderReport(payload: BenchmarkPayload, format: OutputFormat): string {
  if (format === "json") return JSON.stringify(payload, null, 2);
  if (format === "markdown") return renderMarkdown(payload);
  if (format === "sarif") return renderSarif(payload);
  return renderConsole(payload);
}
