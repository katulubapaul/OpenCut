# RNNoise model for speech

`conjoined-burgers.rnnn` is the "conjoined-burgers" model from
[GregorR/rnnoise-models](https://github.com/GregorR/rnnoise-models/tree/3eee541a283fd3b8f81b85b1748e3b9ccbefa04d/conjoined-burgers-2018-08-28)
(file `cb.rnnn`, SHA-256
`f1357c4e5be9dee8467bead486dfced2d75b640c26ad0b594fa7f102322371d9`). Its authors describe
it as "general use in a reasonable recording environment. Fans, AC, computers, etc.",
which is where lessons are recorded. It keeps voices, coughs, laughter and music. The
repository says the models are not creative work and are not subject to copyright.

FFmpeg's `arnndn` filter uses it for "Background noise" in the Audio tab's "Clean up
sound" (see `src/audio-cleanup/audio-cleanup-service.ts`).

The first version of "Clean up sound" used the "somnolent-hogwash" model from the same repository. It removes more
noise, but with some kinds of steady noise it also removed the voice, by up to 40 dB
(pink noise from FFmpeg's `anoisesrc` with seeds 3 and 5, mixed with whisper.cpp's
`samples/jfk.wav`; FFmpeg 7.0 and 8.1 behave the same). Tested against the same noise,
"conjoined-burgers" kept the voice within 0.5 dB every time.
