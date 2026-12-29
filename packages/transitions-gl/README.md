# @opencut/transitions-gl

WebGL2 fragment shaders for OpenCut's Preview that reproduce FFmpeg's `xfade` transitions,
so that a transition looks the same while editing as in the exported video.

## Licence

This package is licensed under the **GNU Lesser General Public License, version 2.1 or (at
your option) any later version** (see `LICENSE`). It is a port of the transition formulas in
FFmpeg's `libavfilter/vf_xfade.c` (FFmpeg 7.0.2), which is:

> Copyright (c) 2020 Paul B Mahol. This file is part of FFmpeg. FFmpeg is free software; you
> can redistribute it and/or modify it under the terms of the GNU Lesser General Public
> License as published by the Free Software Foundation; either version 2.1 of the License,
> or (at your option) any later version.

Changes from the original: the per-plane C loops are rewritten as GLSL ES 3.00 fragment
shaders over RGBA pixels, the horizontal box blur (`hblur`) samples at most 64 points per
pixel, and `frand` is reproduced in JavaScript with 32-bit float arithmetic so it can be
uploaded as a texture.

The rest of OpenCut uses this package only through its exports (`XFADE_SHADERS`,
`buildFragmentShader`, `frandTable`). It can be replaced with a modified version built from
this source.
