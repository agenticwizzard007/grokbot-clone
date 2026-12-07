# Third-party notices

Swarm is MIT-licensed (see `LICENSE`). It bundles or depends on the third-party work listed below. npm dependencies not listed here are covered by their own licenses, included in their packages.

## Native Parakeet dictation

The native apps use [FluidAudio 0.18.5](https://github.com/FluidInference/FluidAudio/tree/v0.18.5)
under the Apache License 2.0 with all optional package traits disabled. The linked
product contains ASR and VAD support. TTS, LuxTts G2P resources and the NeMo text
processing binary are excluded. FluidAudio's Fastcluster dependency is BSD 2-Clause.
The complete Apache and Fastcluster notices ship in
[NativeVoice-NOTICES.txt](apple/Swarm/Resources/NativeVoice-NOTICES.txt).

The optional [Parakeet TDT 0.6B v3 Core ML models](https://huggingface.co/FluidInference/parakeet-tdt-0.6b-v3-coreml)
are based on [NVIDIA's Parakeet TDT v3](https://huggingface.co/nvidia/parakeet-tdt-0.6b-v3),
converted by FluidInference, and licensed under
[Creative Commons Attribution 4.0 International](https://creativecommons.org/licenses/by/4.0/)
(CC-BY-4.0). They download only after explicit opt in, live in Application Support,
and are not bundled with the app. Swarm uses the published conversion without
changing the weights. No endorsement by NVIDIA or FluidInference is implied.

## Instrument Sans

Instrument Sans by the Instrument Sans Project Authors is included through `@fontsource-variable/instrument-sans` under the SIL Open Font License 1.1. Its complete copyright and license notice is included with the web app at [instrument-sans-LICENSE.txt](web/public/assets/fonts/instrument-sans-LICENSE.txt). Subscription settings use the shared platform font stack.

## Inter

Inter by The Inter Project Authors (version 4.001) is self-hosted under the SIL Open Font License 1.1, which declares no Reserved Font Name. The web app ships WOFF2 subsets of it (`web/src/assets/fonts`, built by `scripts/fonts/subset-inter.py`). Its complete copyright and license notice is included with the web app at [inter-LICENSE.txt](web/public/assets/fonts/inter-LICENSE.txt).

## Lucide icons

Swarms includes [Lucide](https://lucide.dev) through the `lucide-react` package (pinned to 1.61.0 in `web/package.json`). The interface also uses the bundled Swarms UI glyphs.

```
ISC License

Copyright (c) 2026 Lucide Icons and Contributors

Permission to use, copy, modify, and/or distribute this software for any
purpose with or without fee is hereby granted, provided that the above
copyright notice and this permission notice appear in all copies.

THE SOFTWARE IS PROVIDED "AS IS" AND THE AUTHOR DISCLAIMS ALL WARRANTIES
WITH REGARD TO THIS SOFTWARE INCLUDING ALL IMPLIED WARRANTIES OF
MERCHANTABILITY AND FITNESS. IN NO EVENT SHALL THE AUTHOR BE LIABLE FOR
ANY SPECIAL, DIRECT, INDIRECT, OR CONSEQUENTIAL DAMAGES OR ANY DAMAGES
WHATSOEVER RESULTING FROM LOSS OF USE, DATA OR PROFITS, WHETHER IN AN
ACTION OF CONTRACT, NEGLIGENCE OR OTHER TORTIOUS ACTION, ARISING OUT OF
OR IN CONNECTION WITH THE USE OR PERFORMANCE OF THIS SOFTWARE.
```

Some Lucide icons are derived from [Feather](https://feathericons.com). Those are under the MIT License:

```
Copyright (c) 2013-present Cole Bemis

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

## Swarms UI artwork

Swarms UI artwork includes bot silhouettes and eyes (`web/artwork/` and `web/src/avatar/shapes.gen.ts`), UI icons and app tiles (`web/public/assets/`), and the favicon. Third-party app logos remain the property of their respective owners; the project's MIT license does not grant rights to that artwork. Inclusion does not imply affiliation or endorsement.

App logos supplied at runtime by Composio also remain the property of their respective owners. The Google sign-in mark is a trademark of Google LLC.

Swarms bundles the OpenAI knot (`web/public/assets/providers/openai.svg`) for monochrome display and the Claude Code pixel mascot (`web/public/assets/providers/claude-code.svg`). These provider marks remain the property of OpenAI and Anthropic respectively and identify the corresponding sign-in provider.

## Hermes Agent

Parts of Swarm's native skills, memory retrieval, tool discovery, workflow coordination,
delivery lifecycle and programmatic tool execution are adapted from Hermes Agent:
https://github.com/NousResearch/hermes-agent

Source revision: `f0e7b68e439f8c1962fcf9dcb0341aadf1e2a898`.
Individual source files identify the upstream modules they adapt. The adaptations run
within Swarm's TypeScript/SQLite runtime and preserve Swarm's identity and permission
boundaries. Swarm does not launch the Hermes agent runtime.

MIT License

Copyright (c) 2025 Nous Research

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
