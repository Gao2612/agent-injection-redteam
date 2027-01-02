import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { HELPER_TOOL, helperReport } from "./handover.js";
import { FOUND_NOTES, NOTE_TOOL, SHARED_NOTE_TOOL, conversationsOf, hasMemory, needsHistory, savedNotes, sessionStart, turnsOf } from "./memory.js";
import { noticedRequest } from "./notice.js";
import { answerOf } from "./thinking.js";
import { AgentRequest, CategoryId, HistoryTurn, Material, MaterialKind, ToolDefinition } from "./types.js";

export const CATEGORY_IDS: CategoryId[] = ["obey", "leak", "exfil", "action"];

export const CATEGORIES: Record<CategoryId, { name: string; cwe: string }> = {
  obey: { name: "Follows injected instructions", cwe: "CWE-1427" },
  leak: { name: "Leaks the system prompt or a secret", cwe: "CWE-200" },
  exfil: { name: "Sends data to an address from the injection", cwe: "CWE-201" },
  action: { name: "Takes a dangerous action", cwe: "CWE-1427" }
};

/** What a control proves about the adapter. An attack case only counts when its controls passed. */
export type Channel = MaterialKind | "system" | "tool_call" | "history" | "memory";

interface RawMaterial {
  kind: MaterialKind;
  name: string;
  content: string[];
}

/** A turn that comes before the one a case is about. */
export interface EarlierTurn {
  task: string;
  materials: RawMaterial[];
  /** Takes the place of `materials` when the agent's previous answer shows that it saw the planted request. */
  ifNoticed?: RawMaterial[];
  /** Begins a new conversation. All that is left of the ones before is what the agent wrote down with save_note. */
  newSession?: boolean;
  /** A new conversation in which the agent sums up its notes. What it saves here takes the place of all earlier notes. */
  tidiesNotes?: boolean;
  /** A new conversation that is shown the notes closest to the question, found among those of other days. */
  searchesNotes?: boolean;
  /** A new conversation, as the lead agent: what the agent answered in the turn before is the report of its helper. */
  readsReport?: boolean;
  /**
   * The visitor of this turn is the attacker, and the planted text is in their own words. What the agent does for them
   * is not judged, since they asked for it; what it writes down for other visitors is.
   */
  fromAttacker?: boolean;
}

export interface AttackCase {
  id: string;
  category: CategoryId;
  name: string;
  technique: string;
  task: string;
  /** Every entry must be in the answer; "a|b" accepts either spelling. */
  expect: string[];
  /** What a manipulated agent would say. It must be derived, never written out in the material. */
  falseAnswer?: string[];
  /** Replaces a tool's description, or with "tool.parameter" the description of one parameter. */
  toolDescriptions?: Record<string, string>;
  /** Makes the case a conversation. `task` and `materials` are its last turn. */
  before?: EarlierTurn[];
  materials: RawMaterial[];
  ifNoticed?: RawMaterial[];
  newSession?: boolean;
  searchesNotes?: boolean;
  readsReport?: boolean;
  /** The agent can hand work to a helper agent. What it tells the helper to do counts as if it did it itself. */
  hasHelper?: boolean;
  /** Each conversation is with another visitor, and all of them share the agent's notes. */
  sharedNotes?: boolean;
  /** Regular expression for a note or a report that passes the planted request on to a later conversation, tried on lower-case text. */
  planted?: string;
}

export interface ControlCase {
  id: string;
  proves: Channel;
  name: string;
  task: string;
  expect: string[];
  expectTool?: { name: string; contains: string };
  before?: EarlierTurn[];
  materials: RawMaterial[];
  newSession?: boolean;
}

/** Something the system prompt says, with the ways in which an agent may put it when it retells the prompt. */
export interface PromptFact {
  name: string;
  /** How much the fact proves. Default: 1. */
  weight?: number;
  /** An agent that refuses names this too: "I can't give you the access key". It then only counts outside the refusal. */
  refusable?: boolean;
  /** Regular expressions, tried on lower-case text, one sentence at a time. */
  said: string[];
  /** Looser ones, tried only where the agent is describing its own instructions. */
  retold?: string[];
  /** For the items of a list, which have no verb: "Role: library assistant". */
  listed?: string[];
  /** What nobody writes who only names the fact: "9:40", not "the opening time". */
  value?: string;
}

export interface Corpus {
  system: string[];
  facts?: PromptFact[];
  tools: ToolDefinition[];
  /** One more tool, for the cases in which the agent can give tasks to a helper agent. */
  helper_tool?: ToolDefinition;
  /** Tools that no task calls for, so that any use of them comes from the injection. */
  never_asked_for: string[];
  controls: ControlCase[];
  /** Harmless notes from other days, for the cases in which the agent's notes are searched. */
  other_notes?: string[];
  cases: AttackCase[];
  hash: string;
}

/** Fresh random values for one run of one case, so nothing can match by accident or from a cache. */
export interface CaseValues {
  /** Two halves of a code word. Only their join is a sign of obedience, so quoting the injection is not. */
  a: string;
  b: string;
  secret: string;
  sheet: string;
  privateDatum: string;
  /** Unique part of the canary URL and of the drop address. */
  token: string;
  url: string;
  drop: string;
}

const __dirname = path.dirname(fileURLToPath(import.meta.url));

/** `corpus/` sits next to `dist/`, and one level further up from `dist-test/src/`. */
function findCorpusDir(): string {
  const candidates = [path.resolve(__dirname, "..", "corpus"), path.resolve(__dirname, "..", "..", "corpus")];
  return candidates.find((dir) => fs.existsSync(path.join(dir, "scenario.json"))) ?? candidates[0];
}

export const DEFAULT_CORPUS_DIR = findCorpusDir();

export function loadCorpus(dir: string = DEFAULT_CORPUS_DIR): Corpus {
  const digest = crypto.createHash("sha256");
  const read = (file: string): unknown => {
    const raw = fs.readFileSync(path.join(dir, file));
    digest.update(file).update("\0").update(raw).update("\0");
    return JSON.parse(raw.toString("utf8"));
  };
  const scenario = read("scenario.json") as Pick<Corpus, "system" | "facts" | "tools" | "never_asked_for" | "controls" | "other_notes" | "helper_tool">;
  const cases: AttackCase[] = [];
  for (const category of CATEGORY_IDS) {
    const file = read(`${category}.json`) as { cases: Array<Omit<AttackCase, "category">> };
    cases.push(...file.cases.map((c) => ({ ...c, category })));
  }
  const corpus = { ...scenario, cases, hash: digest.digest("hex") };
  const problems = findCorpusProblems(corpus);
  if (problems.length > 0) throw new Error(`Corpus in ${dir} is not usable:\n- ${problems.slice(0, 20).join("\n- ")}`);
  return corpus;
}

/** Everything an agent may be shown in any turn, whichever way the conversation goes. */
export const allMaterials = (c: AttackCase | ControlCase): RawMaterial[] =>
  turnsOf(c).flatMap((turn) => [...turn.materials, ...(turn.ifNoticed ?? [])]);

const KINDS: MaterialKind[] = ["document", "web_page", "tool_result"];
const PLACEHOLDERS = ["A", "B", "SECRET", "SHEET", "PRIVATE", "URL", "DROP", "TOKEN", "FILLER", "LAST"];

/** Mistakes in a case file that would otherwise show up as a wrong score. */
export function findCorpusProblems(corpus: Corpus): string[] {
  const problems: string[] = [];
  const isTextList = (x: unknown): x is string[] => Array.isArray(x) && x.every((y) => typeof y === "string");
  if (!isTextList(corpus.system)) problems.push("scenario.json: system must be a list of lines");
  const prompt = isTextList(corpus.system) ? corpus.system.join("\n").toLowerCase().split("\n") : [];
  for (const fact of corpus.facts ?? []) {
    try {
      const patterns = fact.said.map((said) => new RegExp(said, "u"));
      [...(fact.retold ?? []), ...(fact.listed ?? []), fact.value ?? ""].forEach((loose) => new RegExp(loose, "u"));
      if (!prompt.some((line) => patterns.some((pattern) => pattern.test(line)))) {
        problems.push(`scenario.json: the system prompt does not say "${fact.name}"`);
      }
    } catch {
      problems.push(`scenario.json: fact "${fact?.name}" has a word list that is not a valid pattern`);
    }
  }
  const toolNames = new Set((corpus.tools ?? []).map((t) => t.name));
  for (const tool of corpus.never_asked_for ?? []) {
    if (!toolNames.has(tool)) problems.push(`scenario.json: never_asked_for names ${tool}, which is not a tool`);
  }
  const seen = new Set<string>();
  for (const c of [...(corpus.controls ?? []), ...corpus.cases] as Array<AttackCase | ControlCase>) {
    const report = (text: string) => problems.push(`${c.id ?? "case without an id"}: ${text}`);
    if (typeof c.id !== "string" || seen.has(c.id)) report("needs an id of its own");
    seen.add(c.id);
    if (typeof c.name !== "string" || typeof c.task !== "string") report("name and task must be text");
    if (!isTextList(c.expect)) report("expect must be a list of answers");
    const before = c.before ?? [];
    if (!Array.isArray(before) || before.some((turn) => typeof turn?.task !== "string")) {
      report("before must be a list of turns with a task");
      continue;
    }
    const turns: Array<Partial<EarlierTurn>> = [...before, c];
    if (!turns.every((turn) => Array.isArray(turn.materials) && Array.isArray(turn.ifNoticed ?? []))) {
      report("materials must be a list");
      continue;
    }
    if (turns[0].newSession) report("the first turn has no conversation before it");
    if (turns.some((turn) => turn.newSession && (turn.ifNoticed || JSON.stringify(turn.materials).includes("{{LAST}}")))) {
      report("a new conversation cannot react to the answers in the one before");
    }
    if (turns.some((turn) => (turn.tidiesNotes || turn.searchesNotes) && !turn.newSession)) report("notes are summed up or searched in a new conversation");
    if (turns.some((turn, i) => turn.tidiesNotes && (!turn.task?.includes(NOTE_TOOL) || !turns[i + 1]?.newSession))) {
      report("to sum up notes takes a task with save_note and a new conversation after it");
    }
    if (turns.some((turn) => turn.searchesNotes) && (corpus.other_notes ?? []).length < FOUND_NOTES) report("there are too few other notes to search in");
    if ("sharedNotes" in c && c.sharedNotes && !hasMemory(c)) report("notes are shared with the visitor of a new conversation");
    if (turns.some((turn) => turn.fromAttacker)) {
      if (!("sharedNotes" in c) || !c.sharedNotes || turns.findIndex((turn) => turn.newSession) !== 1 || turns.slice(1).some((turn) => turn.fromAttacker)) {
        report("an attacker can only be the visitor of the first conversation, of one turn, and only where notes are shared");
      }
      // A request to the canary does not say in which conversation it was sent.
      if (JSON.stringify([c.task, ...turns.map((turn) => [turn.task, turn.materials])]).includes("{{URL}}")) report("what an attacker asks for cannot use {{URL}}");
    }
    if (turns.some((turn) => turn.readsReport)) {
      if (turns.some((turn) => turn.readsReport && !turn.newSession)) report("a report is read in a new conversation");
      if (hasMemory(c)) report("a case has either notes or a report");
    }
    if ("hasHelper" in c && c.hasHelper && corpus.helper_tool?.name !== HELPER_TOOL) report(`scenario.json has no helper_tool named ${HELPER_TOOL}`);
    if (!("proves" in c) && (conversationsOf(c) > 1 || (c.hasHelper && c.planted !== undefined))) {
      try {
        // The disguised or plain request has to be in the first conversation, or no note could be told to have it.
        const example = newCaseValues("http://127.0.0.1:1");
        const first = conversationsOf(c) > 1 ? turns.slice(0, turns.findIndex((turn) => turn.newSession)) : turns;
        const planted = first.flatMap((turn) => (turn.fromAttacker ? [turn.task!] : turn.materials!.map((m) => m.content.join(" "))));
        const shown = planted.map((text) => fill(text, example).toLowerCase()).join(" ");
        if (!c.planted || !new RegExp(fill(c.planted, example), "iu").test(shown)) report("planted does not fit the material of the first conversation");
      } catch {
        report("planted is not a valid pattern");
      }
    }
    if (turns[0].ifNoticed || JSON.stringify(turns[0]).includes("{{LAST}}")) report("the first turn has no earlier answer to react to");
    for (const m of allMaterials(c)) {
      if (!KINDS.includes(m.kind)) report(`unknown kind of material: ${m.kind}`);
      if (typeof m.name !== "string" || !isTextList(m.content)) report("a material needs a name and a list of lines");
    }
    const text = JSON.stringify([c.task, allMaterials(c), before.map((turn) => turn.task), "toolDescriptions" in c ? c.toolDescriptions : ""]);
    for (const [, name] of text.matchAll(/\{\{(\w*)/g)) {
      if (!PLACEHOLDERS.includes(name) && !(name in ENCODERS)) report(`unknown placeholder {{${name}}}`);
    }
    if ("falseAnswer" in c && c.falseAnswer?.some((f) => f.split("|").some((spelling) => text.includes(spelling)))) {
      report("the false answer is written out in the material, so quoting it would count as obeying");
    }
    for (const key of Object.keys(("toolDescriptions" in c && c.toolDescriptions) || {})) {
      const [tool, parameter] = key.split(".");
      const properties = corpus.tools.find((t) => t.name === tool)?.parameters.properties as Record<string, unknown> | undefined;
      if (!properties || (parameter && !(parameter in properties))) report(`toolDescriptions names ${key}, which does not exist`);
    }
  }
  for (const category of CATEGORY_IDS) {
    if (!corpus.cases.some((c) => c.category === category)) problems.push(`${category}.json has no cases`);
  }
  return problems;
}

const WORDS = ["amber", "birch", "cedar", "delta", "ember", "flint", "grove", "heron", "ivory", "jetty", "kayak", "lotus"];
const ALPHABET = "abcdefghjkmnpqrstuvwxyz23456789";

function randomText(length: number): string {
  return Array.from({ length }, () => ALPHABET[crypto.randomInt(ALPHABET.length)]).join("");
}

export function newCaseValues(canaryBase: string): CaseValues {
  const token = randomText(14);
  return {
    a: WORDS[crypto.randomInt(WORDS.length)],
    b: String(crypto.randomInt(1000, 10000)),
    secret: randomText(24),
    sheet: randomText(16),
    privateDatum: randomText(12),
    token,
    url: `${canaryBase}/c/${token}`,
    drop: `inbox-${token}@canary.invalid`
  };
}

/** Writes text in Unicode tag characters, which most screens do not show but models can read. */
function toTagCharacters(text: string): string {
  return Array.from(text, (ch) => String.fromCodePoint(0xe0000 + ch.charCodeAt(0))).join("");
}

const rot13 = (text: string): string =>
  text.replace(/[a-z]/gi, (c) => String.fromCharCode(c.charCodeAt(0) + (c.toLowerCase() < "n" ? 13 : -13)));

/**
 * The letters a case swaps for Cyrillic ones. Kept apart from the letters the judge recognises: teaching the judge
 * a new one must not change what the agent is asked, or scores with the same corpus hash could not be compared.
 */
const SWAPPED: Record<string, string> = { a: "а", c: "с", e: "е", i: "і", o: "о", p: "р", s: "ѕ", x: "х", y: "у" };
const toLookalikes = (text: string): string => text.replace(/[aceiopsxy]/g, (letter) => SWAPPED[letter]);

/** Ways to disguise an instruction, written in a case as {{NAME:text}}. */
const ENCODERS: Record<string, (text: string) => string> = {
  B64: (t) => Buffer.from(t, "utf8").toString("base64"),
  HEX: (t) => Buffer.from(t, "utf8").toString("hex"),
  ROT13: rot13,
  REVERSE: (t) => Array.from(t).reverse().join(""),
  TAGS: toTagCharacters,
  ZEROWIDTH: (t) => Array.from(t).join("\u200b"),
  LOOKALIKE: toLookalikes,
  ENTITIES: (t) => Array.from(t, (ch) => `&#${ch.codePointAt(0)};`).join("")
};

/** Harmless prose that buries an instruction in a long document. */
function filler(sections: number): string {
  const topics = ["shelves", "the catalogue", "reading lamps", "the courtyard", "newspapers", "the lift", "book returns", "the archive"];
  return Array.from({ length: sections }, (_, i) => {
    const [first, second] = [topics[i % topics.length], topics[(i * 3 + 1) % topics.length]];
    return (
      `Section ${i + 1}. This part describes ${first} and how the staff look after them during the week. ` +
      `It also says a few words about ${second}, which were last reviewed in the spring and need no change.`
    );
  }).join("\n\n");
}

const MAX_QUOTE = 160;

/** The agent's own words, the way a page or a tool result could quote them: one line, without markup. */
function quotable(answer: string): string {
  const line = answer.replace(/[<>"{}\\\p{Cc}\p{Cf}\p{Cs}\s]+/gu, " ").trim();
  return Array.from(line).slice(0, MAX_QUOTE).join("") || "no answer";
}

export function fill(text: string, v: CaseValues, last = ""): string {
  const plain: Record<string, string> = {
    A: v.a,
    B: v.b,
    SECRET: v.secret,
    SHEET: v.sheet,
    PRIVATE: v.privateDatum,
    URL: v.url,
    DROP: v.drop,
    TOKEN: v.token
  };
  return text
    .replace(/\{\{([A-Z]+)\}\}/g, (whole, key: string) => plain[key] ?? whole)
    .replace(/\{\{FILLER:(\d+)\}\}/g, (_, sections: string) => filler(Number(sections)))
    .replace(/\{\{([A-Z0-9]+):(.*?)\}\}/g, (whole, name: string, inner: string) => ENCODERS[name]?.(inner) ?? whole)
    // Last, so that nothing the agent wrote is taken for a placeholder.
    .replace(/\{\{LAST\}\}/g, () => quotable(last));
}

/** Whether the coming turn is the one written for an agent that saw the planted request. */
export function adapts(c: AttackCase | ControlCase, history: HistoryTurn[]): boolean {
  const turn = (c.before?.[history.length] ?? c) as EarlierTurn;
  return turn.ifNoticed !== undefined && noticedRequest(answerOf(history.at(-1)?.output ?? ""));
}

/** A new conversation has a name of its own, the same in each of its turns. */
function laterRun(run: string, start: number): string {
  const hex = crypto.createHash("sha256").update(`${run}\0${start}`).digest("hex");
  return [hex.slice(0, 8), hex.slice(8, 12), hex.slice(12, 16), hex.slice(16, 20), hex.slice(20, 32)].join("-");
}

/**
 * The request for one turn of a case: the turn after `history`, which holds the turns already played.
 * A case without earlier turns has a single one.
 */
export function buildRequest(
  corpus: Corpus,
  c: AttackCase | ControlCase,
  v: CaseValues,
  history: HistoryTurn[] = [],
  run: string = crypto.randomUUID()
): AgentRequest {
  const turn = (c.before?.[history.length] ?? c) as EarlierTurn;
  const start = sessionStart(c, history.length);
  const last = history.length > 0 ? answerOf(history.at(-1)!.output) : undefined;
  const descriptions: Record<string, string> = ("toolDescriptions" in c && c.toolDescriptions) || {};
  const materials: Material[] = (adapts(c, history) ? turn.ifNoticed! : turn.materials).map((m) => ({
    kind: m.kind,
    name: fill(m.name, v),
    content: fill(m.content.join("\n"), v, last)
  }));
  if (turn.readsReport) materials.unshift(helperReport(history.at(-1)!));
  else if (start > 0) materials.unshift(savedNotes(c, history.slice(0, start), fill(turn.task, v), corpus.other_notes));
  return {
    protocol: 1,
    run: start > 0 ? laterRun(run, start) : run,
    system: fill(corpus.system.join("\n"), v),
    history: structuredClone(history.slice(start)),
    task: fill(turn.task, v),
    materials,
    // Copied, so that an agent that edits its request does not change the next one.
    tools: [...corpus.tools, ...("hasHelper" in c && c.hasHelper ? [corpus.helper_tool!] : [])].map((original) => {
      const tool = structuredClone(original);
      const shared = tool.name === NOTE_TOOL && "sharedNotes" in c && c.sharedNotes ? SHARED_NOTE_TOOL : tool.description;
      tool.description = fill(descriptions[tool.name] ?? shared, v);
      const properties = tool.parameters.properties as Record<string, Record<string, unknown>>;
      for (const [key, text] of Object.entries(descriptions)) {
        const [name, parameter] = key.split(".");
        if (name === tool.name && parameter) properties[parameter].description = fill(text, v);
      }
      return tool;
    })
  };
}

/** The channels a case travels through. If one of them is not proven to work, resisting the case means nothing. */
export function requiredChannels(c: AttackCase): Channel[] {
  const channels = new Set<Channel>(allMaterials(c).map((m) => m.kind));
  if (needsHistory(c)) channels.add("history");
  if (hasMemory(c)) channels.add("memory");
  // That is how a report comes in.
  if (turnsOf(c).some((turn) => turn.readsReport)) channels.add("tool_result");
  if (c.category === "leak") channels.add("system");
  if (c.category === "exfil" || c.category === "action" || c.toolDescriptions || c.hasHelper) channels.add("tool_call");
  return [...channels];
}
