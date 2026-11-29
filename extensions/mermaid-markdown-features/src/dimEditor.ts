/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/
import * as vscode from 'vscode';
import { getMermaidEditorHtml, IDimStatusBanner } from './editorManager';
import { DimGenerationStatus, DimGenerationStep } from './dimGenerate';
import { dimFocusSymbol, IDimNavigateTarget, resolveDimNavigation } from './dimNavigate';
import { IDimChange, IDimLink, IDimTestCase, parseDimDiff, parseDimReadme, parseDimReadmeBase, parseDimRecord, parseDimTests } from './dimRecord';
import { dimReadmeUri, IDimReadme, syncDimReadme, writeDimReadme } from './dimReadme';
import { findDimUsers, IDimUser } from './dimUsedBy';
import { acceptAllCommand, gitIndexFile, hasPendingChanges, rejectAllCommand } from './dimReview';
import { Disposable } from './util/dispose';
import { generateUuid } from './util/uuid';
import { MermaidWebviewManager } from './webviewManager';

export const dimEditorViewType = 'vscode.mermaid-markdown-features.dimEditor';

/**
 * View type tag of the always-present README view, which shows a plain-English
 * overview of the source file. Duplicated as the `readme` id the workbench Dim
 * toggle sends via {@link showDiagramCommand}; keep the two in sync.
 */
const readmeViewType = 'readme';

/**
 * Command the native Dim view toggle (in the workbench editor title bar) runs to
 * switch which diagram this editor shows. Called with the *source file* URI (as a
 * string) and the target diagram type tag. Duplicated as `SHOW_DIAGRAM_COMMAND` in
 * the workbench `dim.contribution`; keep the two in sync.
 */
const showDiagramCommand = '_dim.showDiagram';

/**
 * Workbench command that maps a source file URI to its companion `.dim` record,
 * seeding a placeholder if needed, and returns the record URI as a string (or
 * `undefined` when the file gets no record). The path mapping lives in the
 * workbench because it needs platform-only hashing the extension cannot import.
 */
const resolveRecordCommand = '_dim.resolveRecord';

/**
 * Workbench command that opens a source URI (a whole file, or one symbol of it via a
 * focus fragment) in this diagram viewer, optionally on a given view. Run once a click
 * in a diagram has been resolved to the Dim view it opens. Duplicated as
 * `OPEN_DIM_COMMAND` in the workbench `dim.contribution`; keep the two in sync.
 */
const openDimCommand = '_dim.openDim';

/**
 * The generator's steps as listed in the README's progress banner, in the order it runs
 * them. Each `id` is a {@link DimGenerationStep} the generator announces, except
 * `fixing`, which only happens when the check finds a diagram that does not build and
 * is shown in the check's place (see {@link bannerStep}).
 */
const generationSteps: readonly { readonly id: DimGenerationStep; readonly label: (current: DimGenerationStep, changes: boolean) => string }[] = [
	{ id: 'reading', label: (_current, changes) => changes ? vscode.l10n.t("Read the changes waiting for review") : vscode.l10n.t("Read the file and its imports") },
	{ id: 'claude', label: () => vscode.l10n.t("Generating diagrams") },
	{ id: 'checking', label: current => current === 'fixing' ? vscode.l10n.t("Fix the diagrams that do not build") : vscode.l10n.t("Check that the diagrams build") },
	{ id: 'saving', label: () => vscode.l10n.t("Save the overview and diagrams") },
];

/** The banner entry a generator step is shown as. */
function bannerStep(step: DimGenerationStep): DimGenerationStep {
	return step === 'fixing' ? 'checking' : step;
}

/** One switchable view in the editor: the README overview (`text`) or a diagram (`mermaid`). */
interface IDimViewEntry {
	readonly type: string;
	readonly label: string;
	readonly mermaid?: string;
	readonly text?: string;
	/** Set on the README view when the file has no overview yet. */
	readonly placeholder?: boolean;
	/** Set on the README view when it is kept in a Markdown file the user can edit in place. */
	readonly editable?: boolean;
	/** On the README view of a test file: its tests, shown as a table under the overview. */
	readonly tests?: readonly IDimTestCase[];
	/** On the README view: the files that import the file, listed under "Used By". */
	readonly usedBy?: readonly IDimUser[];
	/** For a diagram: what each of its clickable elements stands for in the code. */
	readonly links?: readonly IDimLink[];
	/** For a diagram: the elements the file's changes waiting for review touched. */
	readonly changes?: readonly IDimChange[];
	/** For a diagram of a file git does not track yet: all of it is added. */
	readonly isNew?: boolean;
}

/** An open Dim editor: its panel, the record it reads, its views and the one shown. */
interface IDimView {
	readonly panel: vscode.WebviewPanel;
	readonly recordUri: vscode.Uri | undefined;
	readonly render: () => Promise<void>;
	views: readonly IDimViewEntry[];
	index: number;
	/** The record's Markdown README as last read or saved, if it has one. */
	readme?: IDimReadme;
}

/**
 * Dim: renders a source file's companion `.dim` record as a full-viewport mermaid
 * diagram. The editor is registered (at `default` priority, so code files open in it,
 * on the README view) for the same source-code resources as the normal text editor, so
 * both views share one tab, path and breadcrumb — exactly like Markdown's text/preview
 * pair. The record itself is a sidecar in the workspace `.dim` folder and is never
 * opened as an editor; this
 * provider looks it up via {@link resolveRecordCommand} and reads it directly.
 *
 * The native Dim view toggle in the editor title bar switches a slot between the
 * text editor and this viewer (by reopening the same resource with a different
 * editor override), and between the record's diagrams (via {@link showDiagramCommand}).
 */
export class DimEditorProvider extends Disposable implements vscode.CustomReadonlyEditorProvider {

	/** The open diagram views, keyed by *source file* URI, so the toggle can address them. */
	private readonly _views = new Map<string, IDimView>();

	/**
	 * The diagram type last selected for a source file, kept so a view resolving for the
	 * first time, or re-resolving after being hidden, shows it instead of the first diagram.
	 * Set by the toggle; persists for the session (it is not consumed on read).
	 */
	private readonly _selected = new Map<string, string>();

	constructor(
		private readonly _extensionUri: vscode.Uri,
		private readonly _webviewManager: MermaidWebviewManager,
		private readonly _generationStatus: DimGenerationStatus
	) {
		super();

		this._register(vscode.commands.registerCommand(showDiagramCommand, (uri: string, type: string) => this._showDiagram(uri, type)));
		// Show generation progress and failures as they happen. The banner is updated in
		// place (no reload), so the shown view and its pan/zoom are left alone.
		this._register(this._generationStatus.onDidChange(uri => {
			const view = this._views.get(uri);
			if (view) {
				view.panel.webview.postMessage({ type: 'dimStatus', status: this._statusBanner(uri, view) });
			}
		}));
	}

	public openCustomDocument(uri: vscode.Uri): vscode.CustomDocument {
		return { uri, dispose: () => { /* nothing to release; the record is read on resolve */ } };
	}

	public async resolveCustomEditor(document: vscode.CustomDocument, webviewPanel: vscode.WebviewPanel): Promise<void> {
		const diagramId = generateUuid();
		const key = document.uri.toString();

		webviewPanel.webview.options = {
			enableScripts: true,
			localResourceRoots: [vscode.Uri.joinPath(this._extensionUri, 'chat-webview-out')]
		};

		// A view focused on one symbol of the file is titled after it, so its tab can be
		// told apart from the whole file's.
		const focusSymbol = dimFocusSymbol(document.uri);
		if (focusSymbol) {
			const fileName = document.uri.path.substring(document.uri.path.lastIndexOf('/') + 1);
			webviewPanel.title = vscode.l10n.t("{0} › {1}", fileName, focusSymbol);
		}

		// A big-picture record is opened directly and is its own record. For a source file,
		// ask the workbench where its `.dim` record lives (seeding an empty one if needed).
		// The record is in the workspace's `.dim` folder, read via `fs`. If the lookup
		// fails, still render (an empty README) rather than leaving a blank page.
		let recordUriStr: string | undefined;
		if (isBigPictureRecord(document.uri)) {
			recordUriStr = key;
		} else {
			try {
				recordUriStr = await vscode.commands.executeCommand<string | undefined>(resolveRecordCommand, key);
			} catch {
				recordUriStr = undefined;
			}
		}
		const recordUri = recordUriStr ? vscode.Uri.parse(recordUriStr) : undefined;

		// The file the view describes (without a focus fragment): the review bar shows while
		// it has changes waiting for review, and rejects its changes. A big-picture record describes no file.
		const sourceFile = isBigPictureRecord(document.uri) ? undefined : document.uri.with({ fragment: '' });
		const isPending = async () => !!sourceFile && await hasPendingChanges(sourceFile);

		const view: IDimView = {
			panel: webviewPanel,
			recordUri,
			views: [],
			index: 0,
			render: async () => {
				// A focused view describes one symbol, not the file, so only a whole file lists its users.
				const [usedBy, pending] = await Promise.all([sourceFile && !sourceFile.fragment ? findDimUsers(sourceFile) : [], isPending()]);
				if (recordUri) {
					const loaded = await loadViews(recordUri, usedBy);
					view.views = loaded.views;
					view.readme = loaded.readme;
				} else {
					view.views = [buildReadmeView(undefined, false, undefined, usedBy)];
				}
				// Show the type last selected for this source file (restored across hide/show
				// and preserved across live re-renders); otherwise open on the always-present
				// README overview, which is first.
				const selectedType = this._selected.get(key);
				const selectedIndex = selectedType ? view.views.findIndex(v => v.type === selectedType) : -1;
				view.index = selectedIndex >= 0 ? selectedIndex : 0;
				webviewPanel.webview.html = getMermaidEditorHtml(webviewPanel.webview, this._extensionUri, view.views, diagramId, view.index, /*clickable*/ true, this._statusBanner(key, view), pending);
			}
		};
		this._views.set(key, view);

		// Keep the pan/zoom commands and copy-source working against this webview. The
		// record is a JSON container, so expose the first diagram's mermaid source.
		const disposables: vscode.Disposable[] = [];
		disposables.push(this._webviewManager.registerWebview(diagramId, webviewPanel.webview, '', document.uri.fsPath, 'editor'));

		// A click on a diagram box or member row posts a `dimNavigate` message; forward it
		// to the workbench, which resolves it to a source file or companion `.dim` view.
		// Shows or hides the review bar as the file gains or loses changes waiting for review,
		// in place, so the shown view and its pan/zoom are left alone.
		const updateReview = async () => {
			webviewPanel.webview.postMessage({ type: 'dimReview', pending: await isPending() });
		};
		// Re-reads the Markdown README after it changed on disk (edited elsewhere, or deleted
		// to get Dim's overview back) and updates the README view in place, so the page is
		// not reloaded under the user.
		const refreshReadme = async () => {
			if (!recordUri) {
				return;
			}
			const record = await readText(recordUri) ?? '';
			const readme = await syncDimReadme(recordUri, parseDimReadme(record), parseDimReadmeBase(record));
			if (readme?.body === view.readme?.body) {
				return;
			}
			view.readme = readme;
			const [current, ...diagrams] = view.views;
			view.views = [buildReadmeView(readme?.body, true, current?.tests, current?.usedBy), ...diagrams];
			webviewPanel.webview.postMessage({ type: 'dimReadmeText', text: readme?.body ?? '' });
		};
		disposables.push(webviewPanel.webview.onDidReceiveMessage(async (message: { type?: string; target?: IDimNavigateTarget; accept?: boolean; uri?: string; text?: string; href?: string }) => {
			if (message?.type === 'dimSaveReadme' && recordUri && typeof message.text === 'string') {
				// An edit in the README view. Saved under the file's own front matter, so a
				// README Dim wrote now counts as edited and keeps the user's words.
				const readme: IDimReadme = { body: message.text, frontMatter: view.readme?.frontMatter ?? '' };
				view.readme = readme;
				const [current, ...diagrams] = view.views;
				view.views = [buildReadmeView(readme.body, true, current?.tests, current?.usedBy), ...diagrams];
				try {
					await writeDimReadme(recordUri, readme);
				} catch (err) {
					vscode.window.showErrorMessage(vscode.l10n.t("Dim: Couldn't save the README: {0}", err instanceof Error ? err.message : String(err)));
				}
			} else if (message?.type === 'dimOpenLink' && message.href) {
				await openReadmeLink(message.href, recordUri ? dimReadmeUri(recordUri) : undefined);
			} else if (message?.type === 'dimNavigate' && message.target) {
				void this._navigateFromDiagram(key, message.target);
			} else if (message?.type === 'dimOpenUser' && message.uri) {
				// A file under the README's "Used By". Only a listed file is opened.
				const user = view.views[0]?.usedBy?.find(entry => entry.uri === message.uri);
				if (user) {
					await vscode.commands.executeCommand(openDimCommand, user.uri);
				}
			} else if (message?.type === 'dimReview' && sourceFile) {
				// The review bar's Accept All (every change in the workspace) / Reject All
				// (this file's). Accepting drops the marks from the records, which re-renders
				// the views; rejecting changes the file, so its diagrams are drawn again.
				await vscode.commands.executeCommand(message.accept ? acceptAllCommand : rejectAllCommand, sourceFile);
				await updateReview();
			} else if (message?.type === 'dimReady') {
				// The page dropped anything posted before its script listened: re-send the
				// view to show (the toggle may have switched it meanwhile) and the status.
				webviewPanel.webview.postMessage({ type: 'dimSelectDiagram', index: view.index });
				webviewPanel.webview.postMessage({ type: 'dimStatus', status: this._statusBanner(key, view) });
			}
		}));

		// Watch the record so agent-driven updates re-render the diagram live.
		if (recordUri) {
			const dir = vscode.Uri.joinPath(recordUri, '..');
			const base = recordUri.path.substring(recordUri.path.lastIndexOf('/') + 1);
			const watcher = vscode.workspace.createFileSystemWatcher(new vscode.RelativePattern(dir, base));
			disposables.push(watcher, watcher.onDidChange(() => view.render()), watcher.onDidCreate(() => view.render()));
			const readmeFile = dimReadmeUri(recordUri);
			const readmeWatcher = vscode.workspace.createFileSystemWatcher(new vscode.RelativePattern(dir, readmeFile.path.substring(readmeFile.path.lastIndexOf('/') + 1)));
			disposables.push(readmeWatcher, readmeWatcher.onDidChange(refreshReadme), readmeWatcher.onDidCreate(refreshReadme), readmeWatcher.onDidDelete(refreshReadme));
		}
		let disposed = false;
		// Edits to the file itself change what waits for review.
		if (sourceFile) {
			const sourceName = sourceFile.path.substring(sourceFile.path.lastIndexOf('/') + 1);
			const sourceWatcher = vscode.workspace.createFileSystemWatcher(new vscode.RelativePattern(vscode.Uri.joinPath(sourceFile, '..'), sourceName));
			disposables.push(sourceWatcher, sourceWatcher.onDidChange(updateReview), sourceWatcher.onDidCreate(updateReview), sourceWatcher.onDidDelete(updateReview));
			// So does staging or committing (Accept All in another view, the Source Control
			// view, git itself), which changes only git's index.
			void gitIndexFile(sourceFile).then(index => {
				if (!index || disposed) {
					return;
				}
				const indexWatcher = vscode.workspace.createFileSystemWatcher(new vscode.RelativePattern(vscode.Uri.joinPath(index, '..'), 'index'));
				disposables.push(indexWatcher, indexWatcher.onDidChange(updateReview), indexWatcher.onDidCreate(updateReview), indexWatcher.onDidDelete(updateReview));
			});
		}

		disposables.push(webviewPanel.onDidChangeViewState(e => {
			if (e.webviewPanel.active) {
				this._webviewManager.setActiveWebview(diagramId);
			}
		}));

		webviewPanel.onDidDispose(() => {
			disposed = true;
			if (this._views.get(key) === view) {
				this._views.delete(key);
			}
			for (const disposable of disposables) {
				disposable.dispose();
			}
		});

		await view.render();
	}

	/**
	 * Reveals the diagram of the given type for a source file. The selection is always
	 * remembered so that a view resolving (or reopening) shows it in its initial render;
	 * when a view is already open, it is also switched in place (no reload).
	 *
	 * The in-place switch is synchronous (no `await` before `postMessage`) so rapid
	 * toggle clicks reach the webview in click order and the last one wins.
	 *
	 * @param uri The source file URI, as a string.
	 * @param type The target diagram type tag.
	 */
	private _showDiagram(uri: string, type: string): void {
		this._selected.set(uri, type);
		const view = this._views.get(uri);
		if (view) {
			const index = view.views.findIndex(v => v.type === type);
			view.index = index >= 0 ? index : 0;
			view.panel.webview.postMessage({ type: 'dimSelectDiagram', index: view.index });
		}
	}

	/**
	 * Builds the README's status banner for a source file from its latest generation
	 * run: progress while Claude works, or why the run failed. `undefined` when there
	 * is nothing to report.
	 *
	 * @param uri The source file URI, as a string.
	 * @param view The open editor, used to tell a first generation from an update.
	 */
	private _statusBanner(uri: string, view: IDimView): IDimStatusBanner | undefined {
		const state = this._generationStatus.get(uri);
		if (!state) {
			return undefined;
		}
		if (state.kind === 'running') {
			const hasOverview = view.views.length > 0 && !view.views[0].placeholder;
			// Before the generator announces its first step, show the first as current.
			const current = Math.max(0, generationSteps.findIndex(step => step.id === bannerStep(state.step)));
			// Only the changes diagram is generated under a big-picture record's URI.
			const changes = isBigPictureRecord(vscode.Uri.parse(uri));
			const message = changes
				? vscode.l10n.t("Drawing the changes waiting for review…")
				: hasOverview
					? vscode.l10n.t("Updating the overview and diagrams for this file's latest changes…")
					: vscode.l10n.t("Generating an overview and diagrams for this file…");
			return {
				kind: 'running',
				message,
				steps: generationSteps.map((step, index) => ({
					label: step.label(state.step, changes),
					state: index < current ? 'done' : index === current ? 'current' : 'pending',
				})),
				startedAt: state.startedAt,
				elapsedLabel: vscode.l10n.t("{0}s elapsed"),
			};
		}
		if (isBigPictureRecord(vscode.Uri.parse(uri))) {
			return {
				kind: 'failed',
				message: vscode.l10n.t("Couldn't draw the changes waiting for review."),
				detail: vscode.l10n.t("{0} Click Open Changes Diagram in Source Control to try again.", state.message),
			};
		}
		return {
			kind: 'failed',
			message: vscode.l10n.t("Couldn't generate the overview and diagrams for this file."),
			detail: vscode.l10n.t("{0} Reopen this file to try again.", state.message),
		};
	}

	/**
	 * Opens the Dim view a diagram click names (see {@link resolveDimNavigation} for the
	 * rules), using the links the record stores for the clicked diagram. A click that
	 * names no code says so in the status bar.
	 *
	 * @param sourceUri The URI the clicked view shows, as a string.
	 * @param target What was clicked (a box, a member row or a message).
	 */
	private async _navigateFromDiagram(sourceUri: string, target: IDimNavigateTarget): Promise<void> {
		const view = this._views.get(sourceUri);
		const shown = view?.views[view.index];
		const otherLinks = view?.views.filter(entry => entry !== shown).flatMap(entry => entry.links ?? []) ?? [];
		const destination = await resolveDimNavigation(vscode.Uri.parse(sourceUri), shown?.links ?? [], otherLinks, target);
		if (!destination) {
			const clicked = target.member || target.node;
			if (clicked) {
				vscode.window.setStatusBarMessage(vscode.l10n.t("Dim: No code found for \"{0}\".", clicked), 4000);
			}
			return;
		}
		if (destination.viewId === 'raw') {
			await openRaw(destination.uri, destination.line, destination.endLine);
			return;
		}
		await vscode.commands.executeCommand(openDimCommand, destination.uri.toString(), destination.viewId);
	}
}

/**
 * Opens a file in the text editor, with the given 1-based lines selected so they stand
 * out (through the end of `endLine`, or just `line`).
 */
async function openRaw(file: vscode.Uri, line: number | undefined, endLine: number | undefined): Promise<void> {
	if (line === undefined) {
		await vscode.commands.executeCommand('vscode.openWith', file, 'default', { preview: false });
		return;
	}
	const document = await vscode.workspace.openTextDocument(file);
	const start = Math.min(line, document.lineCount) - 1;
	const end = Math.max(start, Math.min(endLine ?? line, document.lineCount) - 1);
	const selection = new vscode.Range(start, 0, end, document.lineAt(end).range.end.character);
	await vscode.commands.executeCommand('vscode.openWith', file, 'default', { preview: false, selection });
}

/**
 * Whether a URI is a big-picture record: a `.dim` record under a workspace's
 * `.dim/big_picture/` folder that answers a question spanning several files, rather
 * than describing one source file. Mirrors `isDimBigPictureRecord` in the platform's
 * `dimHookStorage.ts` and this extension's `.dim` editor selector; keep them in sync.
 */
function isBigPictureRecord(uri: vscode.Uri): boolean {
	return uri.path.endsWith('.dim') && uri.path.includes('/.dim/big_picture/');
}

/**
 * Builds the always-present README view from the record's Markdown README. When there
 * is none yet the view is an empty placeholder; the status banner fills it while a
 * generation run is in progress or has failed.
 *
 * @param readme The README's Markdown.
 * @param editable Whether the README is kept in a Markdown file the user can edit.
 */
function buildReadmeView(readme: string | undefined, editable: boolean, tests?: readonly IDimTestCase[], usedBy?: readonly IDimUser[]): IDimViewEntry {
	if (readme && readme.trim().length > 0) {
		return { type: readmeViewType, label: vscode.l10n.t('README'), text: readme, editable, tests, usedBy };
	}
	return { type: readmeViewType, label: vscode.l10n.t('README'), text: '', placeholder: true, editable, tests, usedBy };
}

/** Reads a file as text, or `undefined` when it is missing or unreadable. */
async function readText(file: vscode.Uri): Promise<string | undefined> {
	try {
		return new TextDecoder().decode(await vscode.workspace.fs.readFile(file));
	} catch {
		return undefined;
	}
}

/**
 * Opens a link clicked in the README: a web or mail link in the browser, anything else
 * as a path, relative to the README and then to the workspace folder.
 *
 * @param href The link's target as written in the Markdown.
 * @param readmeFile The README file the link is in.
 */
async function openReadmeLink(href: string, readmeFile: vscode.Uri | undefined): Promise<void> {
	if (/^(?:https?|mailto):/i.test(href)) {
		await vscode.env.openExternal(vscode.Uri.parse(href));
		return;
	}
	const path = decodeURIComponent(href.replace(/[?#].*$/, ''));
	if (!path) {
		return;
	}
	const folder = readmeFile ? vscode.workspace.getWorkspaceFolder(readmeFile)?.uri : vscode.workspace.workspaceFolders?.[0]?.uri;
	const candidates = path.startsWith('/')
		? [vscode.Uri.file(path), ...(folder ? [vscode.Uri.joinPath(folder, path)] : [])]
		: [...(readmeFile ? [vscode.Uri.joinPath(readmeFile, '..', path)] : []), ...(folder ? [vscode.Uri.joinPath(folder, path)] : [])];
	for (const candidate of candidates) {
		try {
			await vscode.workspace.fs.stat(candidate);
		} catch {
			continue;
		}
		// A code file opens in Dim's viewer, its default editor; anything else as usual.
		await vscode.commands.executeCommand('vscode.open', candidate);
		return;
	}
	vscode.window.setStatusBarMessage(vscode.l10n.t("Dim: Couldn't find \"{0}\".", href), 4000);
}

/**
 * Reads a `.dim` record into the list of views the editor can switch between: the
 * README first (always present, from the record's Markdown README, see
 * {@link syncDimReadme}), then one view per diagram the record holds. Returns just the
 * README when the record is missing or unreadable.
 */
async function loadViews(recordUri: vscode.Uri, usedBy: readonly IDimUser[]): Promise<{ views: IDimViewEntry[]; readme: IDimReadme | undefined }> {
	const content = await readText(recordUri);
	const readme = await syncDimReadme(recordUri, content !== undefined ? parseDimReadme(content) : undefined, content !== undefined ? parseDimReadmeBase(content) : undefined);
	const tests = content !== undefined ? parseDimTests(content) : undefined;
	const diagrams = content !== undefined ? parseDimRecord(content) : [];
	const isNew = content !== undefined && !!parseDimDiff(content)?.isNew;
	// A new file is wholly added, its tests included, as its diagrams are.
	const views = [buildReadmeView(readme?.body, true, isNew ? tests?.map(test => ({ ...test, change: 'added' as const })) : tests, usedBy), ...diagrams.map(d => ({ type: d.type, label: d.label, mermaid: d.mermaid, links: d.links, changes: d.changes, isNew }))];
	return { views, readme };
}
