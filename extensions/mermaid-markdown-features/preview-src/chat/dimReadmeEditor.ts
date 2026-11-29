/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/
import DOMPurify from 'dompurify';
import { Lexer, marked, Parser, type MarkedOptions, type Token } from 'marked';

/** Messages the README editor posts to the extension. */
export type DimReadmeMessage =
	| { readonly type: 'dimSaveReadme'; readonly text: string }
	| { readonly type: 'dimOpenLink'; readonly href: string };

/** `breaks` keeps single line breaks, so a plain-text overview reads as it was written. */
const markedOptions: MarkedOptions = { gfm: true, breaks: true };

/** Wait this long after the last keystroke before saving. */
const saveDelay = 400;

/** One top-level Markdown block (a paragraph, heading, list, table…) and where its text sits in the source. */
interface IBlock {
	readonly token: Token | undefined;
	readonly start: number;
	/** End of the block's text, before the blank lines that separate it from the next. */
	readonly end: number;
}

/** The README being edited: its whole Markdown, in a textarea. */
interface IEdit {
	readonly textarea: HTMLTextAreaElement;
}

/**
 * The README view's Markdown, edited in place: the README shows rendered, and clicking
 * it turns the whole README into its Markdown source for editing, like opening the
 * `.md` file, with the caret at the part that was clicked. Leaving it (or Escape)
 * renders it again. Task list checkboxes toggle with a click and links open. Edits are
 * saved to the README's Markdown file as you type.
 */
export class DimReadmeEditor {

	private source: string;
	private lastSaved: string;
	private edit: IEdit | undefined;
	private saveTimer: ReturnType<typeof setTimeout> | undefined;

	/**
	 * @param host The element the README renders into.
	 * @param text The README's Markdown.
	 * @param editable Whether the README is kept in a file it can be saved to.
	 * @param post Sends a message to the extension.
	 */
	constructor(
		private readonly host: HTMLElement,
		text: string,
		private readonly editable: boolean,
		private readonly post: (message: DimReadmeMessage) => void
	) {
		this.source = normalize(text);
		this.lastSaved = this.source;
		host.classList.add('dim-md');
		host.classList.toggle('dim-md-editable', editable);
		host.addEventListener('click', event => this.onClick(event));
		host.addEventListener('keydown', event => this.onKeyDown(event));
		this.render();
	}

	/**
	 * Shows Markdown that changed outside this page (the file was edited elsewhere, or
	 * Dim replaced its overview). Ignored while a block is being edited, whose save wins.
	 */
	setText(text: string): void {
		const source = normalize(text);
		if (this.edit || source === this.source) {
			return;
		}
		this.source = source;
		this.lastSaved = source;
		this.render();
	}

	private onClick(event: MouseEvent): void {
		let target = event.target as HTMLElement;
		if (this.edit?.textarea === target) {
			return;
		}
		// Leaving the edit renders the README again before the click lands, so
		// find what is now under the pointer.
		if (!target.isConnected) {
			const under = document.elementFromPoint(event.clientX, event.clientY);
			if (!(under instanceof HTMLElement) || !this.host.contains(under)) {
				return;
			}
			target = under;
		}
		const link = target.closest('a');
		if (link) {
			event.preventDefault();
			const href = link.getAttribute('href');
			if (href) {
				this.post({ type: 'dimOpenLink', href });
			}
			return;
		}
		if (!this.editable) {
			return;
		}
		const block = target.closest<HTMLElement>('.dim-md-block');
		const index = block ? Number(block.dataset.index) : -1;
		if (target instanceof HTMLInputElement && target.type === 'checkbox' && index >= 0) {
			event.preventDefault();
			this.toggleTask(index, Number(target.dataset.task));
			return;
		}
		// A selection being made is not a request to edit.
		if (!window.getSelection()?.isCollapsed) {
			return;
		}
		this.startEdit(index);
	}

	private onKeyDown(event: KeyboardEvent): void {
		if (event.key !== 'Enter' || this.edit || !this.editable) {
			return;
		}
		const block = (event.target as HTMLElement).closest<HTMLElement>('.dim-md-block');
		if (block || event.target === this.host) {
			event.preventDefault();
			this.startEdit(block ? Number(block.dataset.index) : -1);
		}
	}

	/**
	 * Turns the whole README into its Markdown in a textarea, with the caret at the start
	 * of the clicked block (or, for `-1`, at the end).
	 */
	private startEdit(index: number): void {
		if (this.edit) {
			return;
		}
		const block = index >= 0 ? splitBlocks(this.source)[index] : undefined;
		const caret = block ? block.start : this.source.replace(/\s+$/, '').length;
		// Keep the page where it was, rather than jumping to the caret.
		const scroller = this.host.closest<HTMLElement>('.dim-readme');
		const scrollTop = scroller?.scrollTop ?? 0;

		const textarea = document.createElement('textarea');
		textarea.className = 'dim-md-input';
		textarea.spellcheck = true;
		textarea.setAttribute('aria-label', this.host.dataset.editLabel ?? '');
		textarea.value = this.source;
		this.edit = { textarea };
		textarea.addEventListener('input', () => {
			this.autosize(textarea);
			this.updateSource();
			this.scheduleSave();
		});
		textarea.addEventListener('keydown', event => {
			if (event.key === 'Escape' || (event.key === 'Enter' && (event.ctrlKey || event.metaKey))) {
				event.preventDefault();
				textarea.blur();
			}
		});
		textarea.addEventListener('blur', () => {
			if (this.edit?.textarea === textarea) {
				this.commit();
			}
		});

		this.host.replaceChildren(textarea);
		this.host.classList.remove('dim-readme-placeholder');
		this.autosize(textarea);
		textarea.setSelectionRange(caret, caret);
		textarea.focus({ preventScroll: true });
		if (scroller) {
			scroller.scrollTop = scrollTop;
		}
	}

	/** Ends the edit in progress, if any: renders the README again and saves it. */
	private commit(): void {
		if (!this.edit) {
			return;
		}
		this.updateSource();
		this.edit = undefined;
		this.render();
		this.save();
	}

	private updateSource(): void {
		if (!this.edit) {
			return;
		}
		this.source = normalize(this.edit.textarea.value);
	}

	/** Flips the `index`-th task checkbox of a block between `[ ]` and `[x]`. */
	private toggleTask(index: number, task: number): void {
		const block = splitBlocks(this.source)[index];
		if (!block) {
			return;
		}
		let seen = 0;
		const text = this.source.substring(block.start, block.end).replace(/^(?<lead>[ \t>]*(?:[-*+]|\d+[.)])[ \t]+\[)(?<mark>[ xX])\]/gm, (whole, lead: string, mark: string) =>
			seen++ === task ? `${lead}${mark === ' ' ? 'x' : ' '}]` : whole);
		this.source = this.source.substring(0, block.start) + text + this.source.substring(block.end);
		this.render();
		this.save();
	}

	private render(): void {
		const blocks = splitBlocks(this.source);
		const elements = blocks.map((block, index) => {
			const element = document.createElement('div');
			element.className = 'dim-md-block';
			element.dataset.index = String(index);
			if (this.editable) {
				element.tabIndex = 0;
			}
			const html = block.token ? Parser.parse([block.token], markedOptions) : marked.parse(this.source, { ...markedOptions, async: false });
			element.innerHTML = DOMPurify.sanitize(html);
			// Task list checkboxes are rendered disabled; here a click toggles them.
			element.querySelectorAll<HTMLInputElement>('input[type="checkbox"]').forEach((checkbox, task) => {
				checkbox.disabled = !this.editable;
				checkbox.dataset.task = String(task);
			});
			return element;
		});
		this.host.replaceChildren(...elements);
		this.host.tabIndex = this.editable && elements.length === 0 ? 0 : -1;
		this.host.classList.toggle('dim-readme-placeholder', elements.length === 0);
	}

	private scheduleSave(): void {
		clearTimeout(this.saveTimer);
		this.saveTimer = setTimeout(() => this.save(), saveDelay);
	}

	private save(): void {
		clearTimeout(this.saveTimer);
		this.saveTimer = undefined;
		if (this.source !== this.lastSaved) {
			this.lastSaved = this.source;
			this.post({ type: 'dimSaveReadme', text: this.source });
		}
	}

	private autosize(textarea: HTMLTextAreaElement): void {
		textarea.style.height = 'auto';
		textarea.style.height = `${textarea.scrollHeight}px`;
	}
}

/** Line endings as `\n`, which the Markdown lexer also uses, so offsets line up. */
function normalize(text: string): string {
	return text.replace(/\r\n?/g, '\n');
}

/**
 * Splits Markdown into its top-level blocks. Falls back to the whole source as one
 * block (rendered and edited at once) if the lexer's tokens do not add up to the source.
 */
function splitBlocks(source: string): IBlock[] {
	if (!source.trim()) {
		return [];
	}
	let tokens: Token[];
	try {
		tokens = Lexer.lex(source, markedOptions);
	} catch {
		tokens = [];
	}
	if (tokens.map(token => token.raw).join('') !== source) {
		return [{ token: undefined, start: 0, end: source.replace(/\s+$/, '').length }];
	}
	const blocks: IBlock[] = [];
	let offset = 0;
	for (const token of tokens) {
		if (token.type !== 'space' && token.type !== 'def') {
			blocks.push({ token, start: offset, end: offset + token.raw.replace(/\s+$/, '').length });
		}
		offset += token.raw.length;
	}
	return blocks;
}
