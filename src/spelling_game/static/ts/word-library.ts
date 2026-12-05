import { read } from "./storage.js";

export { save, isAdmin } from "./storage.js";

interface PracticeWord {
  word: string;
  difficulty: "easy" | "medium" | "hard";
  audio?: string;
}

function isPracticeWord(value: unknown): value is PracticeWord {
  if (!value || typeof value !== "object") return false;

  const item = value as Record<string, unknown>;

  return (
    typeof item.word === "string" && 
    /^[a-z]+(?:[-'][a-z]+)*$/.test(item.word) &&
    ["easy", "medium", "hard"].includes(String(item.difficulty)) &&
    typeof item.audio === "string" &&
    item.audio.startsWith("data:audio/")
  );
}

export function custom(): PracticeWord[] {
  const stored = read("spelling.words", []);
  return Array.isArray(stored) ? stored.filter(isPracticeWord) : [];
}

export function words(builtIns: PracticeWord[]): PracticeWord[] {
  const combined = new Map(
    builtIns.map(item => [item.word, item]),
  );

  for (const item of custom()) {
    if (!combined.has(item.word)) {
      combined.set(item.word, item);
    }
  }

  return [...combined.values()]
}

// Keep the current audio object alive during playback.
let activeAudio: HTMLAudioElement | null = null;

export function play(item: PracticeWord): Promise<void> {
  if (item.audio) {
    if (activeAudio) {
      return Promise.reject(new Error("Wait for the recording to finish."));
    }

    return new Promise((resolve, reject) => {
      const audio = new Audio(item.audio);
      activeAudio = audio;

      function cleanup(): void {
        audio.onended = null;
        audio.onerror = null;
        activeAudio = null;
      }

      audio.onended = () => {
        cleanup();
        resolve();
      };

      audio.play().catch(() => {
        cleanup();
        reject(new Error("The recording could not be played."));
      });
    });
  }

  if (!("speechSynthesis" in window)) {
    return Promise.reject(
      new Error("Browser speech is unavailable in this browser.")
    );
  }

  return new Promise((resolve, reject) => {
    const utterance = new SpeechSynthesisUtterance(item.word);
    utterance.lang = "en-US";
    utterance.onend = () => resolve();
    utterance.onerror = () => reject(new Error("The pronounciation could not be played."));

    window.speechSynthesis.speak(utterance);
  });
}