# RNNoise model for speech

`somnolent-hogwash.rnnn` is the "somnolent-hogwash" model from
[GregorR/rnnoise-models](https://github.com/GregorR/rnnoise-models/tree/3eee541a283fd3b8f81b85b1748e3b9ccbefa04d/somnolent-hogwash-2018-09-01)
(file `sh.rnnn`, SHA-256
`70bb6685eb0c2a1d18e2918dca3fbfbd39317010b1802eb1b6ea73a92f3fdec0`). It is trained to keep
speech and remove recording noise, which is what lesson recordings have. The repository
says the models are not creative work and are not subject to copyright.

FFmpeg's `arnndn` filter uses it for "Background noise" in the Audio tab's "Clean up
sound" (see `src/audio-cleanup/audio-cleanup-service.ts`).
