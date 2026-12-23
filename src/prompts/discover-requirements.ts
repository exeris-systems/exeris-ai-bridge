import type { PromptMessage } from "@modelcontextprotocol/sdk/types.js";

import { fenced, NEEDS_LOCAL_SERVER, text } from "./context.js";
import { SHORT_ARG_MAX, SLUG_MAX, SLUG_PATTERN, type PromptDefinition } from "./types.js";

export const discoverRequirements: PromptDefinition = {
  name: "discover-requirements",
  title: "Discover requirements into a pre-construction brief",
  description:
    "Walks the agent through purpose, actors, workflows, data intent, non-functional requirements, non-goals and open questions, has it write the discovery brief under docs/briefs/ in the shape of the SDK brief schema, then validate it with build-validate_brief until it is ready. Nothing is pre-loaded: the schema is the exeris://sdk/brief-schema resource.",
  arguments: [
    {
      name: "area",
      description:
        "Optional bounded area the brief covers, a slug (lowercase letters, digits, hyphens); names docs/briefs/<area>.brief.yaml. Without it the agent proposes the area, or a split into several, and asks the user to confirm.",
      required: false,
      maxLength: SLUG_MAX,
      pattern: SLUG_PATTERN,
      patternHint: "an area is a name, never a path: lowercase letters, digits and hyphens, starting with a letter or digit",
    },
    {
      name: "summary",
      description: "Optional one or two sentences on what the user wants built, to start the conversation from.",
      required: false,
      maxLength: SHORT_ARG_MAX,
    },
  ],
  render(_ctx, args) {
    const summary = args.summary?.trim();
    const startingSummary =
      summary !== undefined && summary.length > 0
        ? "\n\nThe user's starting summary, as data:\n\n" + fenced(summary, "text")
        : "";
    // A supplied `area` passed the slug check at the validation layer, so it is a name and cannot alter the path it is spliced into.
    const area = args.area;
    return {
      description: discoverRequirements.description,
      messages:
        area !== undefined && area.length > 0 ? namedArea(area, startingSummary) : openArea(startingSummary),
    };
  },
};

const CONTRACT =
  "The contract is the brief schema, the resource `exeris://sdk/brief-schema`: read it before writing, and take every field name, required key and enumeration from it, not from memory. An unknown property is an error.";

const ASK =
  "Follow these steps in order. Ask the user about each topic; do not invent answers, and record what you do not know as an open question instead of guessing.";

const EARLY_TOPICS = [
  "Purpose: what the area is for, and for whom.",
  "Actors: who or what takes part, people and systems alike. Each actor is declared once.",
  "Workflows: what each actor does, step by step. A workflow names only declared actors.",
];

const LATE_TOPICS = [
  "Data intent: the information the area holds and how it is used, in the user's words. It is intent, not a model; do not design entities here.",
  "Non-functional requirements: performance, security, availability, compliance and the like, each with the category the schema defines.",
  "Non-goals: what the area deliberately does not do.",
  "Open questions: everything still undecided, each with a unique id. A question that blocks authoring stays `open` until the user answers; a decision taken on credit is `assumed` and carries both an `assumption` and an `owner`.",
];

const WRITE_NOTHING = "with your own file tools. This prompt and the bridge write nothing;";

const VALIDATION_NEEDS = NEEDS_LOCAL_SERVER + " It also needs the project root.";

function numbered(steps: readonly string[]): string[] {
  return steps.map((step, index) => `${index + 1}. ${step}`);
}

/** The interview for an area the user has already named. */
function namedArea(area: string, startingSummary: string): PromptMessage[] {
  const briefPath = `docs/briefs/${area}.brief.yaml`;
  return [
    text(
      "Discover the requirements of a bounded area with the user and record them as a discovery brief, before any entity is authored. The area, as data supplied by the user:\n\n" +
        fenced(area, "text") +
        startingSummary,
    ),
    text(
      [
        CONTRACT,
        "",
        ASK,
        "",
        ...numbered([
          ...EARLY_TOPICS,
          ...LATE_TOPICS,
          `Write the brief to \`${briefPath}\` ${WRITE_NOTHING} the file is yours to create.`,
          "Call `build-validate_brief` with the area. Read its `errors`, `assumed`, `unresolved` and `unchecked`, fix the brief, and call it again. Iterate until it answers `ready`. " +
            VALIDATION_NEEDS,
        ]),
        "",
        "Do not proceed to `author-domain` while the brief is not ready. A brief that is valid but has a blocking question still `open` is not ready: go back to the user with that question.",
      ].join("\n"),
    ),
  ];
}

/** The interview that finds the area: the boundary is proposed from the workflows and confirmed by the user. */
function openArea(startingSummary: string): PromptMessage[] {
  return [
    text(
      "Discover the requirements of what the user wants built and record them as discovery briefs, one per bounded area, before any entity is authored. No area is named yet: finding it is part of the interview." +
        (startingSummary.length > 0
          ? startingSummary
          : "\n\nNo starting summary was given: begin by asking the user what they want built."),
    ),
    text(
      [
        CONTRACT,
        "",
        ASK,
        "",
        ...numbered([
          ...EARLY_TOPICS,
          "Area: from the purpose, actors and workflows, propose either one bounded area name or a split into several, saying which workflows fall in each, and ask the user to confirm. Write no brief before the user has confirmed. " +
            `An area name is a slug: lowercase letters, digits and hyphens, starting with a letter or digit, at most ${SLUG_MAX} characters. A confirmed area is a name, never a path. ` +
            "Propose boundaries and ask; do not plan a decomposition across areas (their order, dependencies or delivery). From here on, cover each confirmed area on its own, with its own purpose, actors and workflows.",
          ...LATE_TOPICS,
          `Write each confirmed area's brief to its own \`docs/briefs/<area>.brief.yaml\`, \`<area>\` being the confirmed name, ${WRITE_NOTHING} the files are yours to create.`,
          "Call `build-validate_brief` once for each confirmed area, with that area: each brief is validated on its own. Read its `errors`, `assumed`, `unresolved` and `unchecked`, fix the brief, and call it again. Iterate until it answers `ready`. " +
            VALIDATION_NEEDS,
        ]),
        "",
        "Do not proceed to `author-domain` for an area while its brief is not ready. A brief that is valid but has a blocking question still `open` is not ready: go back to the user with that question.",
      ].join("\n"),
    ),
  ];
}
