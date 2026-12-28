import type { AiProviderInfoV1 } from "@opencut/contracts";

import type { DraftItem } from "../planning/draft.js";
import type {
  AiPlanningProvider,
  PlanningProviderAnswer,
  PlanningRequest,
} from "../planning/provider.js";
import {
  buildBRollSuggestions,
  buildCaptionStyling,
  buildChapterMarkers,
  buildEmphasis,
  buildRemovals,
  buildTitleCard,
  DEFAULT_EDUCATION_OPTIONS,
} from "./builders.js";

/*
 * The built-in education planner. It is an AiPlanningProvider that runs entirely on this
 * computer with fixed rules, so it needs no AI service and sends nothing anywhere. It
 * picks builders from words in the Creator's request:
 *
 *   silence/pauses/dead air  filler/um/uh   jump cut/tighten   chapter   title
 *   caption/subtitle         emphasis/highlight/key points     b-roll/footage
 *   "clean up", "polish", "improve", "everything" and "all" choose every builder.
 */

export const EDUCATION_PLANNER_ID = "education-local";

const TOPICS: readonly { readonly id: Topic; readonly pattern: RegExp }[] = [
  { id: "silence", pattern: /\b(silence|silent|pauses?|dead air|gaps?)\b/i },
  { id: "fillers", pattern: /\b(fillers?|ums?|uhs?|hesitations?)\b/i },
  { id: "jumpCuts", pattern: /\b(jump[- ]?cuts?|tighten|tighter|snappy|pacing)\b/i },
  { id: "chapters", pattern: /\b(chapters?|sections?|outline)\b/i },
  { id: "title", pattern: /\b(titles?|intro card)\b/i },
  { id: "captions", pattern: /\b(captions?|subtitles?)\b/i },
  {
    id: "emphasis",
    pattern: /\b(emphasi[sz]e|emphasis|highlights?|key points?|key ideas?|important)\b/i,
  },
  { id: "bRoll", pattern: /\b(b-?roll|footage|visuals?|illustrat\w+)\b/i },
];
const EVERYTHING =
  /\b(clean ?up|polish|improve|everything|all of|all edits|make (it|this) (better|clearer)|clearer)\b/i;

type Topic =
  "silence" | "fillers" | "jumpCuts" | "chapters" | "title" | "captions" | "emphasis" | "bRoll";

export const EDUCATION_PLANNER_INFO: AiProviderInfoV1 = {
  id: EDUCATION_PLANNER_ID,
  name: "Built-in education edits",
  destination: "This computer (nothing is sent)",
  location: "local",
  contentCategories: ["project_structure", "transcript"],
};

export function selectTopics(instruction: string): Set<Topic> {
  if (EVERYTHING.test(instruction)) return new Set(TOPICS.map((topic) => topic.id));
  return new Set(
    TOPICS.filter((topic) => topic.pattern.test(instruction)).map((topic) => topic.id),
  );
}

export class EducationEditPlanner implements AiPlanningProvider {
  public readonly info = EDUCATION_PLANNER_INFO;

  public async propose(request: PlanningRequest): Promise<PlanningProviderAnswer> {
    const topics = selectTopics(request.instruction);
    const options = DEFAULT_EDUCATION_OPTIONS;
    if (topics.size === 0) {
      return {
        draft: {
          unsupported:
            "The built-in editor can shorten pauses, remove filler words, tighten jump cuts, add chapters, title cards and emphasis labels, restyle captions, and suggest B-roll searches. Try one of those, or ask to clean up the lesson.",
          items: [],
        },
        model: "education-rules-1",
      };
    }
    const { context } = request;
    const items: DraftItem[] = [
      ...buildRemovals(
        context,
        {
          fillers: topics.has("fillers"),
          silence: topics.has("silence"),
          jumpCuts: topics.has("jumpCuts"),
        },
        options,
      ),
      ...(topics.has("chapters") ? buildChapterMarkers(context, options) : []),
      ...(topics.has("title") ? buildTitleCard(context, undefined, options) : []),
      ...(topics.has("emphasis") ? buildEmphasis(context, options) : []),
      ...(topics.has("captions") ? buildCaptionStyling(context) : []),
    ];
    return {
      draft: {
        items,
        suggestions: topics.has("bRoll") ? buildBRollSuggestions(context, options) : [],
      },
      model: "education-rules-1",
    };
  }
}
