# What we run locally

Facet is built and used with everything on the home network: no cloud service hears or
sees anything. This page lists what that takes, with links to each project. Facet itself
needs only the first part (a model server); the rest adds tools, cameras, people and voices.

```mermaid
flowchart LR
  subgraph Faces
    A[Facet app<br/>Tauri]
    W[Web face<br/>browser]
    B[Facet board<br/>ESP32-S3]
  end
  subgraph Mac["Model server (a Mac)"]
    O[(oMLX<br/>chat · STT · TTS · embeddings)]
  end
  subgraph Box["Tool server (a Linux box)"]
    T[(MCP tool server<br/>Spring AI)]
    DB[(SQLite<br/>facet.db)]
    V[voiceprint helper<br/>SpeechBrain ECAPA]
    K[(Kokoro-FastAPI)]
  end
  H[(Home Assistant)]
  A & W & B -- models --> O
  A & W & B -- tools, faces, voices --> T
  T --- DB
  T -- embeddings --> O
  T -- fingerprints --> V
  T -- MCP tools, cameras, sensors --> H
```

## The model server

- **[oMLX](https://github.com/jundot/omlx)**: an inference server for Apple Silicon (MLX), with an
  OpenAI-compatible API. One Mac serves every model below; each Facet talks to it directly.
  Any other OpenAI-compatible server works as well. See [setup](setup.md#omlx).
- The models it serves for Facet:
  - **Chat:** a [Qwen](https://huggingface.co/Qwen) vision-language model (it takes pictures, for
    `look` and the cameras); smaller ones such as [Gemma](https://ai.google.dev/gemma) work too.
  - **Speech-to-text:** [NVIDIA Parakeet TDT 0.6B v3](https://huggingface.co/nvidia/parakeet-tdt-0.6b-v3)
    (an MLX build).
  - **Speech:** [Qwen3-TTS](https://github.com/QwenLM/Qwen3-TTS) Base, which clones each persona's
    voice from a short clip. [Kokoro](https://huggingface.co/hexgrad/Kokoro-82M) is the other choice
    (fixed voices, lighter). Facet uses one speech model at a time.
  - **Embeddings:** [Qwen3-Embedding](https://github.com/QwenLM/Qwen3-Embedding), used by the tool
    server to find memories by meaning.

## The tool server

- **[facet-mcp](https://github.com/lilBadWolf/facet-mcp)**, our MCP tool server: started from [mbahrainwala/mcpServer](https://github.com/mbahrainwala/mcpServer),
  a [Spring Boot](https://spring.io/projects/spring-boot) and [Spring AI](https://spring.io/projects/spring-ai)
  server with a large set of tools (web search, Wikipedia, weather, math, unit conversion…).
  It keeps the ones Facet uses, and our own code adds:
  - one server, several MCP endpoints with their own tool lists (a curated one for the Facets,
    an admin one with a key), over SSE and Streamable HTTP, with a call log and a result cache;
  - memory (recall by meaning, facts about each person), notes, reminders;
  - the Facet network: finding the boards, passing messages, check-ins, rooms and arrivals;
  - the house's cameras, the face catalog and the voice catalog (the People page);
  - Integrations: Home Assistant's cameras, motion sensors and MCP tools;
  - music from a folder, a dashboard, and a daily backup.
  See [tools](tools.md) for what Facet expects of a tool server.
- **[SQLite](https://www.sqlite.org/)** (through [sqlite-jdbc](https://github.com/xerial/sqlite-jdbc)):
  one file, `facet.db`, holding memories and their vectors, the people, their face fingerprints and
  pictures, their voice fingerprints and recordings, and the small lists (reminders, kept
  messages, cameras, integrations).
- **Face recognition:** [OpenCV](https://opencv.org/)'s YuNet (finds faces) and SFace (a fingerprint
  for each), from the [OpenCV model zoo](https://github.com/opencv/opencv_zoo), run inside the tool
  server.
- **voiceprint helper** (in facet-mcp, `./install.sh --voices`): a small Python service next to the tool server that
  turns a recording into a voice fingerprint with [SpeechBrain](https://speechbrain.github.io/)'s
  [ECAPA speaker model](https://huggingface.co/speechbrain/spkrec-ecapa-voxceleb) (CPU is enough,
  about 0.2 s a clip). The tool server does the matching.
- **[Kokoro-FastAPI](https://github.com/remsky/Kokoro-FastAPI)**: a second Kokoro speech server, on
  the same box (optional; handy for testing voices without the Mac).

## Home

- **[Home Assistant](https://www.home-assistant.io/)**: its [MCP Server](https://www.home-assistant.io/integrations/mcp_server/)
  integration gives personas the house's controls through the tool server; its cameras and
  motion sensors feed `look` and room arrivals (Integrations page); and it can make every Facet
  announce something (`/facets/announce`). The board can also be an Assist satellite over
  [Wyoming](https://www.home-assistant.io/integrations/wyoming/).

## Facet itself

All **custom code**, in this repository:

- **Web face and Persona Studio** (`web/`): the face engine, the browser brain, the People and
  Integrations pages; plain JavaScript, no framework.
- **Desktop app** (`desktop/`): the web face in a [Tauri](https://tauri.app/) window, with the
  flasher, sharing on the network and self-updates.
- **Board firmware** (`firmware/`): C on [ESP-IDF](https://github.com/espressif/esp-idf) for the
  [Waveshare ESP32-S3-Touch-AMOLED-2.16](https://docs.waveshare.com/ESP32-S3-Touch-AMOLED-2.16),
  built in Espressif's [ESP-IDF Docker image](https://hub.docker.com/r/espressif/idf).
- **Body nodes** (`firmware-node/`): ESP32-C3 boards over ESP-NOW (early).
