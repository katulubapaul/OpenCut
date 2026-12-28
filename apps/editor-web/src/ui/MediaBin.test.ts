import { describe, expect, it } from "vitest";

import { parseImportPaths } from "./MediaBin.js";

describe("parseImportPaths", () => {
  it("reads one path per line and skips blank lines", () => {
    expect(parseImportPaths("/media/a.mp4\n\n  /media/b.wav  \r\n")).toEqual([
      "/media/a.mp4",
      "/media/b.wav",
    ]);
  });

  it('removes the quotes Windows "Copy as path" adds', () => {
    expect(
      parseImportPaths(
        "\"C:\\Users\\Admin\\Downloads\\6684246-uhd_3840_2160_25fps.mp4\"\n'/media/it is.mp4'",
      ),
    ).toEqual(["C:\\Users\\Admin\\Downloads\\6684246-uhd_3840_2160_25fps.mp4", "/media/it is.mp4"]);
  });

  it("keeps quotes that are part of a name or do not match", () => {
    expect(parseImportPaths('/media/say "hi".mp4\n"/media/open.mp4\n""')).toEqual([
      '/media/say "hi".mp4',
      '"/media/open.mp4',
    ]);
  });
});
