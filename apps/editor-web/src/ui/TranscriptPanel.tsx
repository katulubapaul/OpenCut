import type {
  ProjectSnapshotV1,
  SourceAssetV1,
  TranscriptionConsentResponseV1,
  TranscriptionV1,
  TranscriptV1,
  TranscriptWordV1,
} from "@opencut/contracts";
import {
  findSourceRangeOnTimeline,
  sourceTimeAtTimeline,
  wordAtSourceTime,
} from "@opencut/timeline-core";
import {
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
} from "react";

import { activeVariant } from "../store/editor-store.js";
import { orderedTracks } from "../timeline/timeline-geometry.js";
import { useEditor, useEditorState } from "./editor-context.js";
import { trackLabels } from "./Timeline.js";
import { assetDisplayName } from "./MediaBin.js";
import { formatTimecode } from "./timecode.js";

/*
 * The Transcript panel (Requirements 3.1 to 3.3, 10.1, 10.2, 10.4).
 *
 * Starting a transcription always shows what will be sent and where before anything
 * leaves the editor; the first transfer of this Project's content to a remote service is
 * called out. Transcripts are shown as a list of words: arrow keys move, Shift extends the
 * selection, Enter jumps the playhead to the word, and Delete proposes removing the
 * selected words from the Timeline. Nothing is removed until the proposal is approved.
 */

function hasAudio(asset: SourceAssetV1): boolean {
  return (
    (asset.kind === "video" || asset.kind === "audio") &&
    asset.probe.streams.some((stream) => stream.kind === "audio")
  );
}

function rangeText(range: { startUs: number; endUs: number }): string {
  return `${formatTimecode(range.startUs)} to ${formatTimecode(range.endUs)}`;
}

export function transcriptionStatusText(operation: TranscriptionV1): string {
  const parts = operation.completedRanges.length + operation.failedRanges.length;
  switch (operation.status) {
    case "queued":
      return "Transcription is waiting to start.";
    case "extracting_audio":
      return "Preparing audio for transcription…";
    case "transcribing":
      return `Transcribing… ${String(parts)} parts done.`;
    case "completed":
      return "Transcription finished.";
    case "partial":
      return `Transcription finished with ${String(operation.failedRanges.length)} part${operation.failedRanges.length === 1 ? "" : "s"} missing. The rest of the transcript and the project are unchanged.`;
    case "failed": {
      const reason = (operation.errorMessage ?? operation.failedRanges[0]?.message ?? "").trim();
      return `Transcription failed: ${reason === "" ? "no part could be transcribed" : reason}`;
    }
  }
}

function TranscribeForm({ asset, onDone }: { asset: SourceAssetV1; onDone: () => void }) {
  const { store } = useEditor();
  const providers = useEditorState((state) => state.transcription.providers);
  const [providerId, setProviderId] = useState<string>("");
  const [language, setLanguage] = useState("en");
  const [pending, setPending] = useState<TranscriptionConsentResponseV1 | null>(null);
  const [busy, setBusy] = useState(false);
  const providerFieldId = useId();
  const languageFieldId = useId();
  const confirmRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    if (store.getState().transcription.providers.status === "idle") {
      void store.loadTranscriptionProviders();
    }
  }, [store]);

  const provider =
    providers.items.find((item) => item.id === providerId) ?? providers.items[0] ?? null;
  useEffect(() => {
    if (pending !== null) confirmRef.current?.focus();
  }, [pending]);

  if (providers.status === "ready" && providers.items.length === 0) {
    return (
      <p role="status">
        No transcription service is configured, so nothing can be transcribed. Nothing was sent.
      </p>
    );
  }
  if (provider === null) return <p role="status">Loading transcription services…</p>;

  if (pending !== null) {
    const { consent, firstTransfer } = pending;
    const ranges = consent.ranges.map(rangeText).join(", ");
    return (
      <div role="group" aria-label="Confirm transcription" className="transcribe-confirm">
        {firstTransfer ? (
          <p role="alert">
            This is the first time this project sends content to {consent.destination}.
          </p>
        ) : null}
        <p data-testid="transcription-disclosure">
          {`Audio from ${assetDisplayName(asset)} (${ranges}) will be sent to ${consent.destination} (${provider.name}) to be transcribed in ${language}. Only the audio is sent: not the project, its name, or other files.`}
        </p>
        <button
          ref={confirmRef}
          type="button"
          disabled={busy}
          onClick={() => {
            setBusy(true);
            void store.startTranscription(consent, language).then((started) => {
              setBusy(false);
              if (started !== null) onDone();
            });
          }}
        >
          Send audio and transcribe
        </button>{" "}
        <button type="button" onClick={onDone}>
          Cancel
        </button>
      </div>
    );
  }

  return (
    <form
      aria-label={`Transcribe ${assetDisplayName(asset)}`}
      onSubmit={(event) => {
        event.preventDefault();
        setBusy(true);
        void store.prepareTranscription(asset.id, provider.id).then((result) => {
          setBusy(false);
          setPending(result);
        });
      }}
    >
      <label htmlFor={providerFieldId}>Transcription service</label>{" "}
      <select
        id={providerFieldId}
        value={provider.id}
        onChange={(event) => setProviderId(event.target.value)}
      >
        {providers.items.map((item) => (
          <option key={item.id} value={item.id}>
            {item.name} ({item.destination})
          </option>
        ))}
      </select>{" "}
      <label htmlFor={languageFieldId}>Spoken language</label>{" "}
      <select
        id={languageFieldId}
        value={language}
        onChange={(event) => setLanguage(event.target.value)}
      >
        {provider.languages.map((code) => (
          <option key={code} value={code}>
            {code}
          </option>
        ))}
      </select>{" "}
      <button type="submit" disabled={busy}>
        Review what will be sent
      </button>{" "}
      <button type="button" onClick={onDone}>
        Cancel
      </button>
    </form>
  );
}

interface FlatWord {
  readonly word: TranscriptWordV1;
  readonly segmentIndex: number;
  /** First Timeline position, or null when the word is not on the Timeline. */
  readonly timelineUs: number | null;
}

function flatten(snapshot: ProjectSnapshotV1, transcript: TranscriptV1): FlatWord[] {
  return transcript.segments.flatMap((segment, segmentIndex) =>
    segment.words.map((word) => ({
      word,
      segmentIndex,
      timelineUs:
        findSourceRangeOnTimeline(snapshot, transcript.assetId, {
          startUs: word.startUs,
          endUs: word.endUs,
        })[0]?.range.startUs ?? null,
    })),
  );
}

function TranscriptWords({
  transcript,
  asset,
}: {
  transcript: TranscriptV1;
  asset: SourceAssetV1;
}) {
  const { store } = useEditor();
  const snapshot = useEditorState((state) => state.project.snapshot);
  const playheadUs = useEditorState((state) => state.playheadUs);
  const proposal = useEditorState((state) => state.transcription.proposal);
  const words = useMemo(
    () => (snapshot === null ? [] : flatten(snapshot, transcript)),
    [snapshot, transcript],
  );
  const [active, setActive] = useState(0);
  const [anchor, setAnchor] = useState<number | null>(null);
  const listId = useId();
  const approveRef = useRef<HTMLButtonElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const ownProposal = proposal?.transcriptId === transcript.id ? proposal : null;

  useEffect(() => {
    if (ownProposal !== null) approveRef.current?.focus();
  }, [ownProposal]);

  const currentWordId = useMemo(() => {
    if (snapshot === null) return null;
    const sourceUs = sourceTimeAtTimeline(snapshot, transcript.assetId, playheadUs);
    return sourceUs === null ? null : (wordAtSourceTime(transcript, sourceUs)?.id ?? null);
  }, [snapshot, transcript, playheadUs]);

  const clampedActive = Math.min(active, Math.max(0, words.length - 1));
  const [selStart, selEnd] =
    anchor === null ? [-1, -2] : [Math.min(anchor, clampedActive), Math.max(anchor, clampedActive)];
  const selectedIds = words.slice(Math.max(0, selStart), selEnd + 1).map((item) => item.word.id);

  function seekTo(index: number): void {
    const target = words[index]?.timelineUs;
    if (target !== null && target !== undefined) store.setPlayhead(target);
  }

  function propose(): void {
    if (selectedIds.length > 0) store.proposeTranscriptRemoval(transcript.id, selectedIds);
  }

  function onKeyDown(event: ReactKeyboardEvent<HTMLDivElement>): void {
    const move = (to: number) => {
      const next = Math.min(Math.max(0, to), words.length - 1);
      if (event.shiftKey) setAnchor(anchor ?? clampedActive);
      else setAnchor(next);
      setActive(next);
    };
    switch (event.key) {
      case "ArrowRight":
      case "ArrowDown":
        move(clampedActive + 1);
        break;
      case "ArrowLeft":
      case "ArrowUp":
        move(clampedActive - 1);
        break;
      case "Home":
        move(0);
        break;
      case "End":
        move(words.length - 1);
        break;
      case "Enter":
        seekTo(clampedActive);
        break;
      case "Delete":
      case "Backspace":
        propose();
        break;
      case "Escape":
        setAnchor(null);
        break;
      default:
        return;
    }
    // Keep these keys away from the global Timeline shortcuts.
    event.preventDefault();
    event.stopPropagation();
  }

  if (words.length === 0) {
    return (
      <p>
        No words were recognized
        {transcript.failedRanges.length > 0 ? " in the transcribed parts" : ""}.
      </p>
    );
  }
  const activeWord = words[clampedActive];

  return (
    <>
      <div
        role="toolbar"
        aria-label={`Transcript actions for ${assetDisplayName(asset)}`}
        className="command-bar"
      >
        <button type="button" disabled={selectedIds.length === 0} onClick={propose}>
          Remove selected words
        </button>{" "}
        <button
          type="button"
          disabled={activeWord?.timelineUs == null}
          onClick={() => seekTo(clampedActive)}
        >
          Go to word
        </button>
      </div>
      <p className="hint" id={`${listId}-hint`}>
        Arrow keys move between words, Shift extends the selection, Enter moves the playhead to the
        word, and Delete proposes removing the selection.
      </p>
      <div
        ref={listRef}
        role="listbox"
        aria-multiselectable="true"
        aria-label={`Transcript of ${assetDisplayName(asset)}`}
        aria-describedby={`${listId}-hint`}
        aria-activedescendant={
          activeWord === undefined ? undefined : `${listId}-${activeWord.word.id}`
        }
        tabIndex={0}
        className="transcript-words"
        onKeyDown={onKeyDown}
      >
        {words.map((item, index) => {
          const selected = index >= selStart && index <= selEnd;
          const proposed = ownProposal?.wordIds.includes(item.word.id) ?? false;
          const startsSegment = index === 0 || words[index - 1]?.segmentIndex !== item.segmentIndex;
          return (
            <span key={item.word.id}>
              {startsSegment && index > 0 ? <br /> : null}
              {startsSegment ? (
                <span className="transcript-time" aria-hidden="true">
                  {item.timelineUs === null ? "--:--.---" : formatTimecode(item.timelineUs)}{" "}
                </span>
              ) : null}
              <span
                id={`${listId}-${item.word.id}`}
                role="option"
                aria-selected={selected}
                data-word-id={item.word.id}
                data-current={item.word.id === currentWordId}
                data-active={index === clampedActive}
                data-proposed={proposed}
                data-on-timeline={item.timelineUs !== null}
                title={
                  item.timelineUs === null ? "Not on the timeline" : formatTimecode(item.timelineUs)
                }
                className="transcript-word"
                onClick={(event) => {
                  if (event.shiftKey) setAnchor(anchor ?? clampedActive);
                  else setAnchor(index);
                  setActive(index);
                  if (!event.shiftKey) seekTo(index);
                  listRef.current?.focus();
                }}
              >
                {item.word.text}
              </span>{" "}
            </span>
          );
        })}
      </div>
      {transcript.failedRanges.length > 0 ? (
        <ul aria-label="Parts that could not be transcribed" className="transcript-failed">
          {transcript.failedRanges.map((range) => (
            <li key={`${String(range.startUs)}-${String(range.endUs)}`}>
              Source {rangeText(range)} could not be transcribed.
            </li>
          ))}
        </ul>
      ) : null}
      {ownProposal === null ? null : (
        <div
          role="group"
          aria-label="Proposed removal"
          className="transcript-proposal"
          data-testid="transcript-proposal"
        >
          <p>
            {`Remove "${ownProposal.text}" from the timeline: ${ownProposal.ranges.map(rangeText).join(", ")} (${(ownProposal.removedDurationUs / 1_000_000).toFixed(2)} s). Later clips move earlier to close the gap. You can undo this.`}
          </p>
          <button
            ref={approveRef}
            type="button"
            onClick={() => {
              void store.approveTranscriptProposal().then(() => {
                setAnchor(null);
                listRef.current?.focus();
              });
            }}
          >
            Approve removal
          </button>{" "}
          <button
            type="button"
            onClick={() => {
              store.dismissTranscriptProposal();
              listRef.current?.focus();
            }}
          >
            Dismiss
          </button>
        </div>
      )}
    </>
  );
}

function CaptionGenerator({ transcript }: { transcript: TranscriptV1 }) {
  const { store } = useEditor();
  const snapshot = useEditorState((state) => state.project.snapshot);
  const variant = activeVariant(snapshot);
  const tracks = variant === undefined ? [] : orderedTracks(variant);
  const labels = trackLabels(tracks);
  const captionTracks = tracks.filter((track) => track.kind === "caption");
  const [choice, setChoice] = useState<string>("");
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const fieldId = useId();
  const target = choice === "" ? (captionTracks[0]?.id ?? "new") : choice;
  const existing = captionTracks.find((track) => track.id === target)?.clips.length ?? 0;
  const targetLabel = target === "new" ? "a new caption track" : (labels.get(target) ?? target);

  function generate(): void {
    setBusy(true);
    setConfirming(false);
    void store.generateCaptions(transcript.id, target).then(() => setBusy(false));
  }

  return (
    <div role="group" aria-label="Generate captions" className="caption-generator">
      <label htmlFor={fieldId}>Captions track</label>{" "}
      <select
        id={fieldId}
        value={target}
        onChange={(event) => {
          setChoice(event.target.value);
          setConfirming(false);
        }}
      >
        {captionTracks.map((track) => (
          <option key={track.id} value={track.id}>
            {labels.get(track.id)} ({track.clips.length} captions)
          </option>
        ))}
        <option value="new">New caption track</option>
      </select>{" "}
      {confirming ? (
        <span role="alert">
          {`Replace the ${String(existing)} caption${existing === 1 ? "" : "s"} on ${targetLabel}? You can undo this.`}{" "}
          <button type="button" onClick={generate}>
            Replace captions
          </button>{" "}
          <button type="button" onClick={() => setConfirming(false)}>
            Keep current captions
          </button>
        </span>
      ) : (
        <button
          type="button"
          disabled={busy}
          onClick={() => (existing > 0 ? setConfirming(true) : generate())}
        >
          Generate captions
        </button>
      )}
    </div>
  );
}

function AssetTranscript({ asset }: { asset: SourceAssetV1 }) {
  const snapshot = useEditorState((state) => state.project.snapshot);
  const operations = useEditorState((state) => state.transcription.operations);
  const [transcribing, setTranscribing] = useState(false);
  const transcript = Object.values(snapshot?.transcripts ?? {}).find(
    (item) => item.assetId === asset.id,
  );
  const latest = [...operations].reverse().find((operation) => operation.assetId === asset.id);
  const active =
    latest !== undefined && ["queued", "extracting_audio", "transcribing"].includes(latest.status);
  const name = assetDisplayName(asset);

  return (
    <section aria-label={`Transcript for ${name}`} className="asset-transcript">
      <h4>{name}</h4>
      {latest === undefined ? null : (
        <p role="status" aria-live="polite" data-testid={`transcription-status-${asset.id}`}>
          {transcriptionStatusText(latest)}
        </p>
      )}
      {transcribing ? (
        <TranscribeForm asset={asset} onDone={() => setTranscribing(false)} />
      ) : (
        <button
          type="button"
          disabled={active || asset.availability !== "available"}
          onClick={() => setTranscribing(true)}
        >
          {transcript === undefined ? `Transcribe ${name}…` : `Transcribe ${name} again…`}
        </button>
      )}
      {transcript === undefined ? null : <CaptionGenerator transcript={transcript} />}
      {transcript === undefined ? null : <TranscriptWords transcript={transcript} asset={asset} />}
    </section>
  );
}

export function TranscriptPanel() {
  const assets = useEditorState((state) => state.project.snapshot?.assets);
  const withAudio = Object.values(assets ?? {}).filter(hasAudio);
  return (
    <section aria-labelledby="transcript-heading" className="transcript-panel">
      <h3 id="transcript-heading">Transcript</h3>
      {withAudio.length === 0 ? (
        <p>Import media with speech to transcribe it.</p>
      ) : (
        withAudio.map((asset) => <AssetTranscript key={asset.id} asset={asset} />)
      )}
    </section>
  );
}
