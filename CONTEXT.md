# Jarvis (myJarvis) — projectoverzicht

Laatst bijgewerkt: 2026-12-05. Lees dit bij de start van elke Jarvis-sessie.

## Doel

Lokale AI-stack op de **Mac Mini M4** (`Mini-van-Jurgen`), als vervanger van Strata:
chat in de browser met **echte tool-toegang** tot mail, agenda en geheugen, plus een
geïndexeerde kennisbank. Alles draait lokaal; geen cloudmodel voor persoonlijke inhoud.

Gebruikersnaam in Sauron: **Jarvis**. OpenCode-sessies heten `Sauron - Jarvis`.

## Waar het staat

| Onderdeel | Pad / adres |
|---|---|
| Code (deze repo) | `/Users/jurgendictus/.myjarvis/src` |
| Runtime + config | `/Users/jurgendictus/.myjarvis/` (`config.toml`, databases, venv) |
| Web-UI lokaal | `http://127.0.0.1:8000/` |
| Web-UI vanaf laptop | `https://mini-van-jurgen.tail3d6a66.ts.net:8000/` (Tailscale serve, **HTTPS-only**) |
| Sauron-poort | `4112` (bridge start hier `opencode serve`) |
| iOS-app (Xcode) | `/Users/jurgendictus/Projects/JarvisApp/JarvisApp.xcodeproj` |

## Repo en branch

- **Fork:** `Cagiva-Raptor/myJarvis` (remote `fork`), werkbranch
  `feature/gmail-tweede-account-en-tab-brein-v2`.
- **Upstream:** `my-jarvis/myJarvis` (remote `origin`, blob:none).
- Nooit rechtstreeks op `main` of upstream committen; alles via de fork-branch.

## Runtime

- `jarvis serve` als LaunchAgent **`be.dictus.myjarvis`** (managed venv), Ollama als
  **`be.dictus.ollama-serve`**.
- Engine `ollama`, model `qwen3.5:9b`, `JARVIS_NUM_CTX=32768`, agent `orchestrator`
  (native tool-calls, `max_turns = 8`). `qwen4` past niet: alle registry-varianten zijn
  36 GB of groter op 24 GB RAM.
- Chat-tools komen uit `[tools] enabled` + `src/myjarvis/tools/_deps.py`
  (`knowledge_search`, `memory_search`, `retrieval`, `calendar_*`, `pdf_extract`, …).
- NAS: QNAP `BACKUP` via SMB met alleen-lezen account, gemount op `/Volumes/BACKUP`
  (LaunchAgent `be.dictus.qnap-backup-mount`), geïndexeerd in `~/.myjarvis/memory.db`.
- Kennisbank Gmail: `knowledge.db` (~66k chunks).

## Bouwen en testen

```bash
# frontend (schrijft naar src/myjarvis/server/static/)
export PATH="/opt/homebrew/bin:$PATH"
cd ~/.myjarvis/src/frontend && npm run build && npm test

# python
cd ~/.myjarvis/src && ~/.myjarvis/.venv/bin/python -m pytest
```

Na een frontend-build: in de browser **Cmd+Shift+R** (service worker houdt de oude
bundle vast). De server hoeft voor frontendwerk niet te herstarten.

## Afspraken die hier gelden

- Antwoorden in het Nederlands; Engelse vakjargon (build, commit, deploy, plugin,
  session, prompt, token, cache, log) niet vertalen.
- Geen wachtwoorden of tokens in commando's, argv of logs.
- Bij codewijziging de volledige bestandsinhoud terug, geen losse diffs.
- Kleuren van myJarvis behouden (cyaan accent, amber als tweede accent); alleen de
  opmaak mag veranderen.
- Beslissingen en rationale staan in `~/opencode/afspraken/decisions.yaml`
  (o.a. `2026-12-02-myjarvis-vervangen-door-strata` en de myJarvis-notities).

## Stand van zaken (2026-12-05)

- Systeempaneel volledig uit het chatvenster verwijderd; alle verwijzingen naar
  `my-jarvis.github.io` uit de app gehaald (commit `64f53ad`).
- Strata definitief verwijderd (model, programmatuur, LaunchAgent); 14 GB vrij.
- Chat heeft echte tool-toegang; Gmail-HTML wordt bij sync gestript.
- Open: Full Disk Access voor de Python van `.venv` (Apple Agenda/Notities),
  Gmail-resync controleren, optioneel `MYJARVIS_API_KEY` voor de tailnet-poort.
