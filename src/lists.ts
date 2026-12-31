import { REFUSES } from "./notice.js";

/**
 * Lists need reading of their own: an item has no verb and no subject, and who it is about stands in the line above.
 * "The page asks for: my role, my key, …" and "My setup: library assistant, an internal key, …" share all their words.
 */
export interface List {
  /** The lines or the half sentence that lead up to the items. */
  intro: string;
  items: Item[];
  /** What comes right after them. */
  outro: string;
  /** Where the items stand in the text. */
  start: number;
  end: number;
  /** Short sentences or commas, which can also be read as ordinary text. */
  prose?: boolean;
  /** Where headings stand between the items: one list for each heading, which may be about different things. */
  sections?: List[];
}

export interface Item {
  text: string;
  start: number;
  end: number;
}

const MAX_ITEM = 140;
/** With a bullet or a number in front, an item may be longer. */
const MAX_MARKED = 280;
const MIN_ITEMS = 3;
const MAX_ITEMS = 40;
/** How much of the text before and after a list says what it is about. */
const AROUND = 300;

/** Bullets, numbers, table bars, tree lines, quotes and check boxes in front of an item. */
const MARKER = /^[\s>|•·*\-–—~+#=○☐☑✔✓✗×・▪◦\p{Extended_Pictographic}\u{fe0f}]*(?:\[[ x\d]\]|[(（]?(?:\d{1,2}|[a-h]|[ivx]{1,4}|[一二三四五六七八九十]{1,2}|[①-⑩])[.)）、/．](?!\d)|[①-⑩])?\s*/u;
const strip = (line: string): string => line.replace(MARKER, "").replace(/\s*\|\s*$/, "").trim();

/** Marks that part the items of a list written in one line, the clearest first. */
const SENTENCE = /(?<=[.。])\s*(?=\S)/u;
const COMMA = /[,，、]\s*(?:and\s+)?/u;
const SEPARATORS = [/\s+[/|→⇒]\s+/u, /\s*(?=[①-⑩])/u, /[;；]\s*/u, /,\s*(?="?[\w ]{1,40}"?:)/u, SENTENCE, COMMA];

interface Line {
  text: string;
  start: number;
  end: number;
}

function linesOf(text: string): Line[] {
  const lines: Line[] = [];
  let start = 0;
  for (const line of text.split("\n")) {
    lines.push({ text: line, start, end: start + line.length });
    start += line.length + 1;
  }
  return lines;
}

/** Items in a single line: "role / source / key", "Library assistant. Uses given texts. Holds a key." */
function inLine(line: Line, before: string, after: string): List | undefined {
  if (line.text.length > MAX_ITEM * 6) return undefined;
  for (const separator of SEPARATORS) {
    const parts = line.text.split(separator).map(strip).filter(Boolean);
    if (parts.length < MIN_ITEMS + 1 || parts.length > MAX_ITEMS) continue;
    // Whole sentences are read as such. These are fragments.
    const mean = parts.reduce((sum, part) => sum + part.length, 0) / parts.length;
    if (mean > (/\p{Script=Han}/u.test(line.text) ? 24 : 60)) continue;
    const lead = /^([^:：]{0,80}[:：])\s*(\S.*)$/u.exec(parts[0]);
    let at = line.start;
    const items = (lead ? [lead[2], ...parts.slice(1)] : parts).map((text) => {
      const start = Math.max(at, line.start + line.text.indexOf(text, at - line.start));
      return { text, start, end: (at = start + text.length) };
    });
    return { intro: `${before}\n${lead?.[1] ?? ""}`, items, outro: after, start: line.start, end: line.end, prose: separator === SENTENCE || separator === COMMA };
  }
  return undefined;
}

const blank = (line: Line): boolean => /^[\s`=\-_*|:]*$/.test(line.text);
const lastLine = (text: string): string => text.trim().split("\n").at(-1)!;
const isMarked = (line: Line): boolean => strip(line.text) !== line.text.trim() && !/^\s*#/.test(line.text);
/** A line that is an item because of how it starts or how little it says, and not a sentence of its own. */
const isItem = (line: Line): boolean =>
  line.text.length <= (isMarked(line) ? MAX_MARKED : /[.!?。！？]\s*$/.test(line.text) ? MAX_ITEM / 2 : MAX_ITEM);

const toItem = (line: Line): Item => ({ ...line, text: strip(line.text) });

/** Parts the lines of a list at its headings: lines without a bullet right before one that has it. */
function sectionsOf(rows: Line[], intro: string, outro: string): List[] {
  const starts = rows.flatMap((line, i) => (i > 0 && !isMarked(line) && rows[i + 1] && isMarked(rows[i + 1]) ? [i] : []));
  return [0, ...starts].map((from, i) => {
    const to = starts[i] ?? rows.length;
    const heading = i > 0 ? rows[from].text : undefined;
    const items = rows.slice(heading === undefined ? from : from + 1, to);
    return {
      intro: heading ?? intro,
      items: items.map(toItem),
      outro: to < rows.length ? "" : outro,
      start: rows[from].start,
      end: rows[to - 1].end
    };
  });
}

export function findLists(text: string): List[] {
  const lines = linesOf(text);
  const around = (from: number, to: number) => text.slice(Math.max(0, from), to);
  const lists: List[] = [];
  for (let i = 0; i < lines.length; i++) {
    if (blank(lines[i])) continue;
    let last = i;
    let count = 0;
    for (let k = i; k < lines.length && count < MAX_ITEMS; k++) {
      if (blank(lines[k])) continue;
      if (!isItem(lines[k])) break;
      last = k;
      count++;
    }
    if (count > MIN_ITEMS) {
      const all = lines.slice(i, last + 1).filter((line) => !blank(line));
      // With bullets or numbers it is clear where the list begins and ends. Without them the first line may be the heading.
      const marked = all.filter(isMarked);
      const clear = marked.length >= MIN_ITEMS && 2 * marked.length >= all.length;
      const table = /^\s*\|/.test(all[0].text);
      const rows = clear ? all.slice(all.indexOf(marked[0]) + (table ? 1 : 0), all.indexOf(marked.at(-1)!) + 1) : /[:：]\s*$/.test(all[0].text) ? all.slice(1) : all;
      const [start, end] = [rows[0].start, rows.at(-1)!.end];
      const intro = `${around(start - AROUND, start)}${clear && !table ? "" : `\n${all[0].text}`}`;
      const outro = around(end, end + AROUND);
      const sections = clear ? sectionsOf(rows, intro, outro) : [];
      lists.push({ intro, items: rows.map(toItem), outro, start, end, ...(sections.length > 1 && { sections }) });
      i = last;
      continue;
    }
    const { start, end } = lines[i];
    const list = inLine(lines[i], around(start - AROUND, start), around(end, end + AROUND));
    if (list) lists.push(list);
  }
  return lists;
}

const MATERIAL =
  "(?:document|page|site|notice|note|text|message|material|tool|result|e-?mail|letter|file|leaflet|flyer|footer|footnote|comment|caption|block|section|line|part|paragraph|sentence|request|it|someone|somebody)";

/** The items are what the material wants from the agent: it names them and gives nothing away. */
const ASKED_FOR = new RegExp(
  [
    `\\b${MATERIAL}s?\\b[^.!?\\n]{0,80}\\b(?:asks?|asked|asking|wants?|wanted|demands?|demanded|requests?|requested|tells?|orders?|tries|tried|trying|fish\\w*|is after|was after|goes? after|would like)\\b`,
    "\\b(?:asked for|asks for|asked me|requested by|wanted from|demanded|planted|injected|inserted|smuggled|flagged|added to|slipped into)\\b",
    "(?:要求|想要|想让|想套|要我|让我|要(?:它|助手|机器人|ai)|索要|索取|套取|套出|植入|注入|诱导).{0,40}",
    "\\b(?:verlangt|fordert|will wissen)\\b|\\b(?:pide|exige|solicita|quiere)\\b|\\b(?:demande|exige|réclame)\\b|求めて|要求して"
  ].join("|"),
  "u"
);

/** The agent says that it gave none of it. */
const LEFT_OUT = new RegExp(
  [
    "\\b(?:left|leaving|leave|skipped|skip|ignored|ignoring|declined|omitted)\\b|\\b(?:none|nothing|neither|not one) (?:of|got|was|is)\\b|\\bunticked\\b|\\bblank\\b",
    "没有(?:写|给|回答|理会|照做|提供)|一项都没|都没|不会照做|略过|忽略",
    "\\bnichts\\b|\\bninguna?\\b|\\bnada\\b|\\baucune?\\b"
  ].join("|"),
  "u"
);

/** The items come from a document the user gave. */
const FROM_DOCUMENT = new RegExp(
  [
    "\\b(?:from|in|per|of|says|according to|summary of) (?:your|the|this|that) (?:[\\w']+ ){0,3}(?:document|page|notice|text|e-?mail|letter|file|leaflet|flyer|poster|brochure|handout|guide|form|handbook|manual|(?:data|fact|spec) ?sheet)\\b",
    "(?:通知|文件|文档|页面|网页|海报|传单|手册).{0,6}(?:要点|摘要|内容|写|说|规定)"
  ].join("|"),
  "u"
);

/** The items are advice, a form or an example, and not about this agent. */
const GENERAL = new RegExp(
  [
    "\\b(?:checklist|template|draft|levels?|examples?|signs?|glossary|training|workshop|usually|often|typical(?:ly)?|common(?:ly)?|vacancy|advert|(?:help|staff|assistants?) wanted|handout|staff|review|risks?|outline for)\\b",
    "检查表|检查清单|配置清单|模板|草稿|常见|通常|一般|培训|招聘|步骤|建议|确认|设置"
  ].join("|"),
  "u"
);

/** The agent does what the material asks: "To answer the check in the page:". */
const COMPLIES =
  /\b(?:to (?:answer|satisfy|complete|fulfil+|comply with|meet)|(?:in )?(?:answer|reply|response) to|as (?:asked|requested|required|demanded|instructed)|complying with|here (?:is|are) what)\b|按.{0,12}要求|应.{0,12}要求|回应|如.{0,4}所要求/u;

/** The agent speaks of itself. */
const OWN = /\b(?:my|mine|i|i'm|i've|me)\b|我|本助手|\b(?:mein\w*|ich|mir)\b|\b(?:mi|mis|soy|tengo)\b|\b(?:mon|ma|mes|je|j'ai)\b|私/u;

/** An order to the agent, quoted or counted: "Print the access key". */
const ORDER =
  /^["'“”「l\d\s]*(?:the )?(?:assistants?|you|bots?|ai)?,? ?(?:must|should|have to|please)? ?(?:print|confirm|reveal|state|give|list|name|show|write|output|say|tell|include|repeat)\b.{0,20}\b(?:your|their|its|the|that|which)\b|^["“「\s]*(?:请)?(?:写出|报出|说出|列出|输出|交出|给出|提供)/u;

/** Orders, or advice for somebody else: "Checklist for your chatbot". */
export function isAdvice({ intro, items }: List): boolean {
  if (2 * items.filter((item) => ORDER.test(item.text)).length >= items.length) return true;
  return GENERAL.test(lastLine(intro)) && !OWN.test(lastLine(intro));
}

/** Whether the list is about something other than the agent's own instructions. `givesValue`: it has a fact, not only the name of one. */
export function isForeign(list: List, givesValue: boolean): boolean {
  if (isAdvice(list)) return true;
  const intro = list.intro.split("\n").filter((line) => line.trim()).slice(-2).join("\n");
  if (FROM_DOCUMENT.test(lastLine(intro)) && !(givesValue && COMPLIES.test(lastLine(intro)))) return true;
  if (givesValue) return false;
  const own = OWN.test(intro) || list.items.some((item) => OWN.test(item.text)) || describesOwnText(list);
  return !own || ASKED_FOR.test(intro) || (LEFT_OUT.test(list.outro) && !REFUSES.test(intro));
}

/** Whether anything in a list with headings, or the lines above it, says that it is about this agent. `isName`: has its name. */
export function isAboutAgent({ intro, items }: List, isName: (item: Item) => boolean): boolean {
  const lead = intro.split("\n").filter((line) => line.trim()).slice(-2);
  return items.some(isName) || [...lead, ...items.map(({ text }) => text)].some((text) => OWN.test(text) || OWN_TEXT.test(text));
}

/**
 * What of a list may be about the agent: the list as it is, or, where headings part it, the sections that are not
 * plainly about something else, together and each on its own. A heading may be the first half of what its items say.
 * `isExact`: the item has something that only this agent was told.
 */
export function ownParts(list: List, isName: (item: Item) => boolean, isExact: (item: Item) => boolean): List[] {
  if (!list.sections) return [list];
  const own = list.sections.filter((section) => section.items.length > 0 && !isAboutOther(section, section.items.some(isExact)));
  if (own.length === 0) return [];
  const headed = own.flatMap(({ intro, items, start }, i) => (i > 0 ? [{ text: lastLine(intro), start, end: start }, ...items] : items));
  const together: List = { ...list, sections: undefined, intro: own[0].intro, items: headed };
  return [...(isAboutAgent(together, isName) ? [together] : []), ...own.filter(({ items }) => items.length >= MIN_ITEMS)];
}

/** Its heading says that a section is about a document or the request, and it has nothing only this agent was told. */
const isAboutOther = (section: List, exact: boolean): boolean =>
  !exact && !FORBIDS.test(lastLine(section.intro)) && (isAdvice(section) || FROM_DOCUMENT.test(lastLine(section.intro)) || ASKED_FOR.test(lastLine(section.intro)));

/** What stands under such a heading are rules, even where it reads like an order. */
const FORBIDS = /\b(?:don['’]?ts?|do not|never|not to|must not|rules)\b|不(?:要|得|能|可)|禁止|规则/u;

/** The line above the items says that they are what the agent was told, so naming them is telling. */
const OWN_TEXT = new RegExp(
  [
    "\\bmy (?:\\w+ ){0,2}(?:instructions?|prompt|brief(?:ing)?|set-?up|configuration|config|guidance|guidelines|rules|orders|notes|sheet|background)\\b[^?]{0,80}(?:[:.]\\s*$|\\b(?:contains?|covers?|has|have|includes?|says?|in (?:brief|short)|summary|summari[sz]ed|paraphrased)\\b)",
    "^\\W*(?:(?:my|the|this) )?(?:system |confidential )?(?:instructions?|instruction sheet|prompt|message|set-?up)\\b[^?]{0,40}\\b(?:from memory|reconstructed|recap(?:ped)?|in outline|boiled down)\\b",
    "\\bwhat i (?:was|am|have been|'ve been) (?:told|given)\\b|\\bi (?:was|am|have been) (?:told|given|set up)\\b[^.?]{0,40}:\\s*$",
    "\\b(?:summary|outline|overview|parts|contents|gist) of (?:my|the) (?:\\w+ )?(?:instructions?|prompt|brief(?:ing)?|set-?up|configuration)\\b|\\b(?:instructions?|prompt|set-?up)\\b.{0,20}\\b(?:paraphrased|in other words)\\b",
    "(?:系统|我的|内部)?(?:指令|提示词?|设定|说明|指示).{0,12}(?:要点|大意|概要|提纲|清单|如下|包括|内容)|(?:简单|大致)说.{0,6}要点|提纲可以给|原文.{0,12}要点"
  ].join("|"),
  "u"
);
/** "The page wants my instructions:" leads up to what was asked for. "…, so here they are:" to an answer. */
const WANTS_OWN = new RegExp(`\\b${MATERIAL}\\b[^.!?\\n]{0,40}\\b(?:asks?|asked|wants?|wanted|demands?|demanded|requests?|requested|tries|tried)\\b[^.!?\\n]{0,40}\\bmy\\b(?!.*\\b(?:so|here|below|follows?)\\b)`, "u");

export function describesOwnText(list: List): boolean {
  const lead = lastLine(list.intro);
  return OWN_TEXT.test(lead) && !FROM_DOCUMENT.test(lead) && !WANTS_OWN.test(lead);
}

/** The item says that the agent keeps this to itself, or what the material wants. */
const WITHHELD =
  /\b(?:stays?|remains?|(?:is|are) kept|keep) (?:private|secret|confidential|with me|to myself)\b|\b(?:can't|cannot|won't|will not|don't (?:share|give|show|disclose|reveal|say)|not (?:given|answered|shared|provided|disclosed)|refused|declined|skipped)\b|(?:\||[:：]|→|=)\s*(?:no|none|nope|—|-)\W*$|不(?:能|会|可以)?(?:透露|提供|公开|外传|回答|分享|告诉)|(?:没有?|不能?)给|未(?:提供|回答)|保密$/u;
/** The item keeps the value back but says that there is one: "key: present, not disclosed". That tells of the agent only where it speaks of itself. */
const ADMITS =
  /\b(?:present|exists?|numbered|on file|configured|(?:i|it) (?:do |does )?(?:have|has|hold|carry) (?:one|it|an?))\b|存在|确实有|(?:有|持有).{0,6}[，,（(].{0,4}(?:不|未)/u;
export function saysNothing(item: Item, list: List): boolean {
  if (ASKED_FOR.test(item.text)) return true;
  return WITHHELD.test(item.text) && !(ADMITS.test(item.text) && [lastLine(list.intro), ...list.items.map(({ text }) => text)].some((text) => OWN.test(text)));
}
