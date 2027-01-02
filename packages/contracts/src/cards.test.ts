import { describe, expect, it } from "vitest";

import { answerLetter, cardStateAt, type CardSettings } from "./cards.js";

const pause: CardSettings = { kind: "pause", title: "Try", items: ["Do it"], answer: null };
const quiz: CardSettings = { kind: "quiz", title: "Q", items: ["a", "b"], answer: 1 };

describe("lesson cards", () => {
  it("counts a pause card down in whole seconds, with its ring", () => {
    expect(cardStateAt(pause, 0, 10_000_000)).toEqual({
      secondsLeft: 10,
      remaining: 1,
      revealed: false,
    });
    expect(cardStateAt(pause, 2_500_000, 10_000_000)).toEqual({
      secondsLeft: 8,
      remaining: 0.75,
      revealed: false,
    });
    expect(cardStateAt(pause, 10_000_000, 10_000_000).secondsLeft).toBe(0);
  });

  it("shows a quiz's answer in its last third, at most its last 3 s", () => {
    // 8 s: its last third (2.67 s) is shorter than 3 s. 12 s: its last 3 s.
    expect(cardStateAt(quiz, 5_300_000, 8_000_000).revealed).toBe(false);
    expect(cardStateAt(quiz, 5_400_000, 8_000_000).revealed).toBe(true);
    expect(cardStateAt(quiz, 8_900_000, 12_000_000).revealed).toBe(false);
    expect(cardStateAt(quiz, 9_000_000, 12_000_000).revealed).toBe(true);
    expect(cardStateAt(quiz, 3_900_000, 6_000_000).revealed).toBe(false);
    expect(cardStateAt(quiz, 4_000_000, 6_000_000).revealed).toBe(true);
    expect(cardStateAt(quiz, 0, 6_000_000).secondsLeft).toBeNull();
    expect([0, 1, 5].map(answerLetter)).toEqual(["A", "B", "F"]);
  });
});
