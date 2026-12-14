import { describe, expect, it } from "vitest";
import { choosePublicReply } from "@/lib/queue/public-replies";

describe("choosePublicReply", () => {
  it("returns null for an empty reply list", () => {
    expect(choosePublicReply([], () => 0)).toBeNull();
  });

  it("chooses the first reply at the bottom of the random range", () => {
    expect(choosePublicReply(["First", "Second"], () => 0)).toBe("First");
  });

  it("chooses the last reply at the top of the random range", () => {
    expect(choosePublicReply(["First", "Second", "Third"], () => 0.999)).toBe(
      "Third"
    );
  });
});
