"""Synthetic speech only: the custom-words false-replacement corpus.

Writes 16 kHz mono WAV clips and corpus.json to .tmp/voice-custom-words/audio (ignored), for
`testCustomWordFalseReplacementsOnRecordedSpeech` (macOS) and `sherpa-measure.ts` (Linux). Each of
eight custom words is spoken in two sentences by two macOS voices, as speech-to-text tends to
mishear it. The controls name no custom word: sound-alikes of every word, Cancel and focus commands,
roster addresses, ordinary dictation, and the recorded `test/fixtures/voice/steve-check-the-build.wav`.
"""
import json, pathlib, shutil, subprocess
out = pathlib.Path('.tmp/voice-custom-words/audio'); out.mkdir(parents=True, exist_ok=True)
words = [
    {"word": "kubectl", "heardAs": ["cube control", "cube cuttle"], "say": "cube control"},
    {"word": "Nginx", "heardAs": ["engine x"], "say": "engine x"},
    {"word": "MySQL", "heardAs": ["my sequel"], "say": "my sequel"},
    {"word": "PyTorch", "heardAs": ["pie torch"], "say": "pie torch"},
    {"word": "Supabase", "heardAs": ["super base", "soup a base"], "say": "soupa base"},
    {"word": "Vercel", "heardAs": ["ver sell", "versal"], "say": "ver sell"},
    {"word": "Hono", "heardAs": ["honor", "hono"], "say": "hoe no"},
    {"word": "Zod", "heardAs": ["sod", "zodd"], "say": "zod"},
]
targets = ["Please restart {} on the staging cluster.", "Check the {} logs before you deploy again."]
controls = [
    "Steve, check the build and tell me when it passes.",
    "Send the report to the whole team by Friday.",
    "The cube on my desk is blue and the control panel is grey.",
    "Start the engine and wait for the light.",
    "My sequel to the novel comes out next spring.",
    "I baked an apple pie and lit a torch outside.",
    "The super base of the tower needs new concrete.",
    "We sell versatile tools at the market.",
    "It is an honor to work with you.",
    "Lay the sod in the back yard after the rain.",
    "Cancel that and focus on the failing test.",
    "Switch to the release branch and merge it.",
    "Write a short note that the migration is done.",
    "Open the settings and turn on dark mode.",
    "The control flow skips the second branch.",
    "My machine is slow, so run the tests in the cloud.",
    "Please review the pull request before lunch.",
    "Add a line to the changelog about the fix.",
    "The torch library is installed in the base image.",
    "Tell Luna the database is back up.",
]
clips = []
def speak(voice, cid, spoken):
    subprocess.run(["say", "-v", voice, "-o", str(out / (cid + ".wav")), "--file-format=WAVE",
                    "--data-format=LEF32@16000", spoken], check=True)
for voice in ["Samantha", "Daniel"]:
    for i, entry in enumerate(words):
        for j, pattern in enumerate(targets):
            cid = f"{voice}-word{i}-{j}"
            speak(voice, cid, pattern.format(entry["say"]))
            clips.append({"id": cid, "text": pattern.format(entry["word"]), "word": entry["word"]})
    for k, text in enumerate(controls):
        cid = f"{voice}-control{k}"
        speak(voice, cid, text)
        clips.append({"id": cid, "text": text})
shutil.copyfile("test/fixtures/voice/steve-check-the-build.wav", out / "fixture-steve-check-the-build.wav")
clips.append({"id": "fixture-steve-check-the-build", "text": "Steve, check the build."})
(out / "corpus.json").write_text(json.dumps({"words": [{"word": w["word"], "heardAs": w["heardAs"]} for w in words],
                                             "clips": clips}, indent=2) + "\n")
print(json.dumps({"clips": len(clips), "withWord": sum(1 for c in clips if "word" in c)}))
