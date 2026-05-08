# FormCoach

AI-powered workout form tracker that uses computer vision and AI to analyze your exercise form in real time and give personalized coaching feedback.

## What it does

- Uses **MediaPipe Pose** (BlazePose neural network) to detect 33 body landmarks from your webcam at 60fps
- Calculates joint angles in real time and checks them against biomechanically correct form ranges
- Only counts reps that meet perfect form criteria — every rep counted is a clean rep
- Auto-triggers **Claude Vision AI** every 3 clean reps to give personalized conversational coaching cues
- **Voice coaching** using browser SpeechSynthesis API — the coach talks to you during your set
- **Record & Review mode** — record your full set and get a timestamped AI breakdown of your form
- Session summary with total reps, clean reps, bad reps, most common mistake, and form breakdown charts
- Progress tracking with personal records and session history stored in localStorage

## Tech stack

| Layer | Technology |
|---|---|
| Body tracking | MediaPipe Pose — real-time body landmark detection (runs client-side via WASM) |
| AI coaching | Claude Vision API (`claude-sonnet-4-20250514`) — AI form analysis and conversational coaching |
| Voice | Web Speech API — voice coaching, no external service needed |
| Recording | MediaRecorder API — video recording for Record & Review mode |
| Frontend | Vanilla JavaScript, HTML5 Canvas, CSS — no frameworks, no build tools |

## Exercises supported

- Tricep Pushdown (cable or rope)
- Hammer Curls (dumbbell)
- Tricep Dips (bodyweight)
- Tricep Kickback (dumbbell or cable)
- More coming soon

## How to run locally

**Clone the repo**
```bash
git clone https://github.com/Sudish30/formcoach.git
cd formcoach
```

**Start the local server**
```bash
npx serve .
```

Open [http://localhost:3000](http://localhost:3000) in Chrome.

## Setting up the API key

1. Get an Anthropic API key at [console.anthropic.com](https://console.anthropic.com)
2. Open the app and click the gear icon in the top right
3. Enter your API key and click **Save**

The key is saved to localStorage and loaded automatically on every visit.

## Camera setup tips

- Use a phone on a tripod or propped up at hip/waist height
- Position yourself in **side profile** so your full arm is visible
- Stand far enough back that your full upper body is in frame
- Chrome is recommended for best MediaPipe performance

## Project structure

```
formcoach/
├── index.html          — all screens and UI markup
├── style.css           — dark theme styling
├── app.js              — routing, session logic, Claude API, voice coaching
├── pose.js             — MediaPipe initialization, camera, skeleton overlay
├── serve.json          — SPA routing config for local server
└── exercises/
    ├── tricep_pushdown.js
    ├── hammer_curls.js
    ├── tricep_dips.js
    └── tricep_kickback.js
```

## License

MIT
