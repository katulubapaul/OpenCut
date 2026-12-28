# Requirements Document

## Introduction

OpenCut is a desktop-first web video editor for creators who produce educational videos for YouTube and TikTok. The focused MVP combines non-destructive timeline editing, transcript-based editing, automatic captions, education-focused AI assistance, controlled access to Model Context Protocol tools, and exports for horizontal and vertical video. The MVP prioritizes a single creator working on one project at a time. Real-time collaboration, direct social publishing, analytics, a public plugin marketplace, and advanced compositing are outside this specification.

## Glossary

- **OpenCut System**: The complete OpenCut application, including its editing interface, media-processing services, AI features, MCP integration, project storage, and rendering functions.
- **Creator**: A person who imports media, edits a video, uses assisted editing features, and exports the result.
- **Project**: A saved, editable collection of source media, timeline state, captions, settings, and edit history.
- **Source Asset**: An original video, audio, image, or document imported into a Project.
- **Supported Media**: Video, audio, and image formats that the OpenCut System can ingest and decode for editing.
- **Timeline**: The ordered, time-based arrangement of Tracks and Clips that defines the edited video.
- **Track**: A Timeline lane that contains video, audio, caption, or graphic Clips.
- **Clip**: A non-destructive reference to a time range of a Source Asset or a generated visual or audio element.
- **Proxy Media**: A lower-resolution derivative of a Source Asset used to improve editing performance without changing export quality.
- **Preview**: Playback of the current Timeline composition within the editor.
- **Edit History**: The ordered record of reversible Project changes used by undo and redo operations.
- **Transcript**: Time-aligned text representing spoken words in a Source Asset or Timeline.
- **Caption**: Time-bounded on-screen text derived from or linked to a Transcript.
- **Education Edit**: An edit pattern for instructional content, including removal of silence or filler words, emphasis, chapter markers, title cards, and supporting visual suggestions.
- **AI Editing Agent**: The OpenCut component that interprets a Creator request and proposes or performs approved editing operations.
- **Edit Plan**: A human-readable, itemized proposal of Timeline and Project changes produced before an AI Editing Agent applies them.
- **Model Context Protocol (MCP)**: A protocol through which the OpenCut System discovers and invokes capabilities exposed by configured external servers.
- **MCP Server**: A Creator-configured external service that exposes MCP Tools.
- **MCP Tool**: A named capability advertised by an MCP Server, with defined inputs and outputs.
- **Tool Call**: One attempted invocation of an MCP Tool by the OpenCut System.
- **Approval Gate**: A user-interface control that requires explicit Creator consent before a proposed AI change or sensitive Tool Call proceeds.
- **Sensitive Tool Call**: A Tool Call that uploads content, writes external data, spends money, publishes content, or changes an external account.
- **Credential**: A secret value used to authenticate the OpenCut System to an external service.
- **Aspect Ratio**: The proportional relationship between video width and height, including horizontal 16:9 and vertical 9:16.
- **Safe Zone**: A region in which important content remains visible after layout changes or platform interface overlays.
- **Layout Template**: A reusable arrangement of video, captions, graphics, and Safe Zones for an Aspect Ratio.
- **Render Job**: A cancellable background process that encodes a Timeline into an output video file.
- **Export Preset**: A named collection of output settings for a target platform and Aspect Ratio.
- **Autosave Snapshot**: A recoverable saved version of current Project state created automatically.

## Requirements

### Requirement 1: Project and Media Management

**User Story:** As a Creator, I want to create projects and import my recording assets, so that I can organize an educational video edit without altering the originals.

#### Acceptance Criteria

1.1 WHEN a Creator creates a Project, THE OpenCut System SHALL initialize an empty Timeline and persist the Project settings.

1.2 WHEN a Creator imports Supported Media, THE OpenCut System SHALL add each imported item as a Source Asset.

1.3 THE OpenCut System SHALL preserve every Source Asset unchanged during editing operations.

1.4 IF a Creator imports media that the OpenCut System cannot decode, THEN THE OpenCut System SHALL identify the rejected item and explain the unsupported format.

1.5 WHEN a Source Asset requires optimized playback, THE OpenCut System SHALL generate Proxy Media while retaining the Source Asset for final rendering.

### Requirement 2: Non-Destructive Timeline Editing

**User Story:** As a Creator, I want familiar timeline controls, so that I can assemble and refine video, audio, captions, and graphics precisely.

#### Acceptance Criteria

2.1 WHEN a Creator adds a Source Asset to the Timeline, THE OpenCut System SHALL create a Clip that references the Source Asset.

2.2 WHEN a Creator trims, splits, moves, duplicates, or deletes a Clip, THE OpenCut System SHALL update the Timeline without modifying the referenced Source Asset.

2.3 WHEN a Creator adds compatible Clips to separate Tracks, THE OpenCut System SHALL composite the Tracks in Timeline order during Preview.

2.4 WHEN a Creator performs an editing operation, THE OpenCut System SHALL append the operation to the Edit History.

2.5 WHEN a Creator invokes undo or redo, THE OpenCut System SHALL restore the corresponding Project state from the Edit History.

2.6 WHEN the Timeline state changes, THE OpenCut System SHALL refresh the Preview to represent the current composition.

### Requirement 3: Transcript-Based Editing and Captions

**User Story:** As a Creator, I want to edit spoken content through text and generate captions, so that I can work quickly and make educational videos accessible.

#### Acceptance Criteria

3.1 WHEN a Creator requests transcription for media containing speech, THE OpenCut System SHALL generate a Transcript with time alignment to the spoken media.

3.2 WHEN a Creator selects a Transcript range and requests its removal, THE OpenCut System SHALL propose removal of the corresponding Timeline range.

3.3 WHEN a Creator approves a proposed Transcript removal, THE OpenCut System SHALL remove the corresponding Timeline range and close the resulting gap.

3.4 WHEN a Creator generates Captions from a Transcript, THE OpenCut System SHALL create time-bounded Caption Clips linked to the Transcript timing.

3.5 WHEN a Creator edits Caption text or timing, THE OpenCut System SHALL update the Preview without changing the underlying Transcript.

3.6 IF transcription fails for any media range, THEN THE OpenCut System SHALL identify the affected range and preserve all existing Project content.

### Requirement 4: Education-Focused AI Editing

**User Story:** As an education Creator, I want AI assistance tailored to instructional videos, so that I can reduce repetitive editing while retaining editorial control.

#### Acceptance Criteria

4.1 WHEN a Creator submits a natural-language editing request, THE AI Editing Agent SHALL produce an Edit Plan before changing the Project.

4.2 WHEN an Edit Plan proposes Education Edits, THE OpenCut System SHALL show each proposed change with its affected Timeline range and reason.

4.3 WHEN an Edit Plan contains multiple proposed changes, THE OpenCut System SHALL allow the Creator to approve or reject each proposed change individually.

4.4 WHEN a Creator approves a proposed change, THE AI Editing Agent SHALL apply only that approved change to the Project.

4.5 WHEN a Creator rejects a proposed change, THE AI Editing Agent SHALL leave the affected Project state unchanged.

4.6 WHEN the AI Editing Agent applies an approved change, THE OpenCut System SHALL record the change in the Edit History.

4.7 IF the AI Editing Agent cannot map a request to supported editing operations, THEN THE OpenCut System SHALL explain the limitation without changing the Project.

### Requirement 5: MCP Tool Integration

**User Story:** As a Creator, I want OpenCut to use configured MCP tools, so that AI-assisted editing can obtain external context and perform approved supporting tasks.

#### Acceptance Criteria

5.1 WHEN a Creator configures an MCP Server, THE OpenCut System SHALL request explicit consent before enabling its MCP Tools for a Project.

5.2 WHEN an enabled MCP Server advertises MCP Tools, THE OpenCut System SHALL display each available MCP Tool and its declared purpose.

5.3 WHEN the AI Editing Agent proposes a Tool Call, THE OpenCut System SHALL display the target MCP Server, MCP Tool, purpose, and proposed inputs before invocation.

5.4 WHEN a proposed Tool Call is a Sensitive Tool Call, THE OpenCut System SHALL require approval through an Approval Gate before invocation.

5.5 WHEN a Creator denies a Tool Call, THE OpenCut System SHALL not send the proposed inputs to the MCP Server.

5.6 WHEN a Creator approves a Tool Call, THE OpenCut System SHALL invoke only the approved MCP Tool with the approved inputs.

5.7 IF a Tool Call fails or times out, THEN THE OpenCut System SHALL report the failure without applying any dependent Project change.

5.8 THE OpenCut System SHALL prevent Credentials from appearing in Edit Plans, Tool Call histories, and exported Project data.

### Requirement 6: Horizontal and Vertical Video Layouts

**User Story:** As a Creator, I want to adapt one educational edit for YouTube and TikTok, so that I can publish clear horizontal and vertical versions efficiently.

#### Acceptance Criteria

6.1 WHEN a Creator selects an Aspect Ratio, THE OpenCut System SHALL resize the composition canvas to that Aspect Ratio without changing source Timeline timing.

6.2 WHEN a Creator applies a Layout Template, THE OpenCut System SHALL arrange the designated Clips and Captions according to the template.

6.3 WHEN a Creator converts a composition between horizontal 16:9 and vertical 9:16, THE OpenCut System SHALL preserve the original Project version as an editable variant.

6.4 WHEN a composition uses vertical 9:16, THE OpenCut System SHALL display TikTok-oriented Safe Zones in the Preview.

6.5 WHEN a composition uses horizontal 16:9, THE OpenCut System SHALL display YouTube-oriented Safe Zones in the Preview.

6.6 IF automatic reframing cannot keep the designated subject inside the Safe Zone, THEN THE OpenCut System SHALL flag the affected Timeline range for Creator adjustment.

### Requirement 7: Preview and Playback

**User Story:** As a Creator, I want responsive and accurate playback, so that I can evaluate edits before exporting.

#### Acceptance Criteria

7.1 WHEN a Creator starts Preview playback, THE OpenCut System SHALL play the Timeline from the selected playhead position.

7.2 WHILE Preview playback is active, THE OpenCut System SHALL keep audible media synchronized with visible media and Captions.

7.3 WHEN Preview performance cannot sustain the selected quality, THE OpenCut System SHALL allow the Creator to select a lower Preview quality without changing Render Job settings.

7.4 IF a Source Asset is temporarily unavailable, THEN THE OpenCut System SHALL identify each affected Clip and continue loading the remaining Project content.

### Requirement 8: Export and Render Jobs

**User Story:** As a Creator, I want reliable platform-ready exports, so that I can publish finished videos to YouTube and TikTok.

#### Acceptance Criteria

8.1 WHEN a Creator selects an Export Preset, THE OpenCut System SHALL show the output Aspect Ratio, resolution, frame rate, video format, and estimated destination before rendering.

8.2 WHEN a Creator starts a Render Job, THE OpenCut System SHALL render the current Timeline variant without blocking further inspection of the Project.

8.3 WHILE a Render Job is active, THE OpenCut System SHALL display its progress and current status.

8.4 WHEN a Creator cancels a Render Job, THE OpenCut System SHALL stop the job without changing the Project.

8.5 WHEN a Render Job completes, THE OpenCut System SHALL provide the resulting video file and a completion status.

8.6 IF a Render Job fails, THEN THE OpenCut System SHALL preserve the Project and report an actionable failure reason.

8.7 WHEN a Creator selects the YouTube Export Preset, THE OpenCut System SHALL produce a horizontal 16:9 video compatible with YouTube upload requirements.

8.8 WHEN a Creator selects the TikTok Export Preset, THE OpenCut System SHALL produce a vertical 9:16 video compatible with TikTok upload requirements.

### Requirement 9: Project Persistence and Recovery

**User Story:** As a Creator, I want my work saved and recoverable, so that an interruption does not destroy editing progress.

#### Acceptance Criteria

9.1 WHEN a Creator changes persistent Project state, THE OpenCut System SHALL create an Autosave Snapshot after a configurable inactivity interval.

9.2 WHEN a Creator explicitly saves a Project, THE OpenCut System SHALL persist the current Project state and confirm completion.

9.3 IF the previous editing session ended unexpectedly, THEN THE OpenCut System SHALL offer the newest valid Autosave Snapshot for recovery.

9.4 IF an Autosave Snapshot is invalid, THEN THE OpenCut System SHALL retain the last valid saved Project state and report the recovery limitation.

### Requirement 10: Creator Control, Privacy, and Accessibility

**User Story:** As a Creator, I want transparent control over AI, external services, and the editing interface, so that I can use OpenCut safely and accessibly.

#### Acceptance Criteria

10.1 THE OpenCut System SHALL require Creator initiation before sending Source Asset content or Transcript content to an AI service or MCP Server.

10.2 WHEN content is about to be sent to an AI service or MCP Server for the first time in a Project, THE OpenCut System SHALL identify the destination and content categories before transfer.

10.3 WHEN a Creator revokes an MCP Server connection, THE OpenCut System SHALL prevent subsequent Tool Calls to that MCP Server.

10.4 THE OpenCut System SHALL provide keyboard-operated controls for core Timeline, Preview, Transcript, Caption, approval, save, and export actions.

10.5 THE OpenCut System SHALL expose text labels and state information for interactive controls to assistive technology.

10.6 WHEN an AI operation or Tool Call is pending, active, completed, denied, or failed, THE OpenCut System SHALL display its current status.
