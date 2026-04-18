# Bellwright Settlement Planner

intro: one bunch of codex tokens made this, not refined, but hope helpful

This is a git-ready snapshot of the planner as it currently exists. It is meant to be uploaded as its own repo or unpacked on another computer and run locally.

## What Is Included

- React + TypeScript + Vite app source
- current planner UI and data files
- build-cost, material-tier, and worker/housing datasets
- refresh scripts for build costs and building capacities

## What Is Not Included

- your local browser save data
- your personal maps
- `node_modules`
- `dist`
- local exports or other machine-specific files

## Run It Locally

Open a terminal in this folder and run:

```bash
npm install
npm run dev
```

Then open the local URL Vite prints, usually `http://localhost:5173`.

## Build It

To make a production build:

```bash
npm run build
```

That creates a `dist` folder you can host on static hosting or preview locally.

## Preview A Production Build

```bash
npm run build
npm run preview
```

## Upload To GitHub

Create a new empty GitHub repository, then in this folder run:

```bash
git init
git add .
git commit -m "Initial Bellwright planner snapshot"
git branch -M main
git remote add origin https://github.com/YOUR-USER/YOUR-REPO.git
git push -u origin main
```

## Notes

- You still need to load your own map image inside the app.
- Terrain/buildability is approximate.
- Some building costs are partial or unknown where the Bellwright Wiki does not publish complete data.
- Worker-slot and housing-slot data are also incomplete for some buildings, so the UI shows known totals plus unknown-building counts where needed.
