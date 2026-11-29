/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/
import * as vscode from 'vscode';

/**
 * A record's README, kept as a Markdown file beside the record (`foo.ts.dim` →
 * `foo.ts.md`) so it can be edited like any note, in Dim's README view or in another
 * Markdown editor such as Obsidian.
 *
 * The generator still writes the overview into the record's `readme` field. Dim copies
 * it into the Markdown file, stamped in the front matter with a hash of the text it
 * wrote (`dim-generated`). While the body still matches that hash the README is Dim's,
 * and a newer overview replaces it. Once the body is edited it belongs to the user and is
 * never replaced by a new overview; deleting the file brings the generated overview back. A file
 * without the stamp (one an agent or the user wrote) is always the user's.
 *
 * The user's README is still kept up to date: the generator hands it to Claude to correct
 * with the fewest edits (see `generateDimDiagram.sh`), and stamps the record with the hash
 * of the text it revised (`readmeBase`). That revision replaces the README's body, under
 * its own front matter, while the file still holds that text.
 */
export interface IDimReadme {
	/** The Markdown shown and edited in the README view, without the front matter. */
	readonly body: string;
	/** The file's front matter as written (`---` lines included), or `''`. Kept on save. */
	readonly frontMatter: string;
}

/** The front-matter key holding the hash of the overview Dim wrote. */
const generatedKey = 'dim-generated';

/** Matches a Markdown file's leading YAML front matter block and the blank lines after it. */
const frontMatterPattern = /^---\r?\n(?<yaml>[\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)(?:[ \t]*\r?\n)*/;

/**
 * The Markdown README beside a record: the record's path with `.dim` replaced by `.md`.
 *
 * @param recordUri The `.dim` record.
 */
export function dimReadmeUri(recordUri: vscode.Uri): vscode.Uri {
	return recordUri.with({ path: recordUri.path.replace(/\.dim$/, '') + '.md' });
}

/**
 * Brings a record's Markdown README in line with the overview the generator stored in
 * the record (see {@link IDimReadme} for the rules) and returns it, or `undefined` when
 * there is neither a file nor an overview yet.
 *
 * @param recordUri The `.dim` record.
 * @param generated The record's `readme` overview, if it has one.
 */
export async function syncDimReadme(recordUri: vscode.Uri, generated: string | undefined, base: string | undefined): Promise<IDimReadme | undefined> {
	const file = dimReadmeUri(recordUri);
	const current = await readDimReadme(file);
	const overview = generated?.trim();
	if (!overview) {
		return current;
	}
	if (current) {
		const stamp = generatedHash(current.frontMatter);
		const untouched = stamp !== undefined && stamp === hashText(current.body);
		if (!untouched) {
			// The user's README: take the generator's revision of it, if it revised this text.
			if (base === undefined || hashText(current.body) === hashText(overview) || base !== await revisedHash(current.body)) {
				return current;
			}
			const revised: IDimReadme = { body: overview, frontMatter: current.frontMatter };
			try {
				await writeDimReadme(recordUri, revised);
			} catch {
				return current;
			}
			return revised;
		}
		if (stamp === hashText(overview)) {
			return current;
		}
	}
	const readme: IDimReadme = {
		body: overview,
		frontMatter: `---\n# Dim keeps this README in step with the code until you edit it. Delete the file to get Dim's version back.\n${generatedKey}: ${hashText(overview)}\n---\n\n`,
	};
	try {
		await writeDimReadme(recordUri, readme);
	} catch {
		// Still show the overview when the folder is read-only.
	}
	return readme;
}

/**
 * Reads a Markdown README, or `undefined` when the file is missing or unreadable.
 *
 * @param file The README file (see {@link dimReadmeUri}).
 */
async function readDimReadme(file: vscode.Uri): Promise<IDimReadme | undefined> {
	let content: string;
	try {
		content = new TextDecoder().decode(await vscode.workspace.fs.readFile(file));
	} catch {
		return undefined;
	}
	const match = frontMatterPattern.exec(content);
	return match
		? { frontMatter: match[0], body: content.substring(match[0].length) }
		: { frontMatter: '', body: content };
}

/**
 * Writes a record's Markdown README: its front matter, then the body ending in one newline.
 *
 * @param recordUri The `.dim` record the README belongs to.
 * @param readme The README to write.
 */
export async function writeDimReadme(recordUri: vscode.Uri, readme: IDimReadme): Promise<void> {
	const body = readme.body.replace(/\s+$/, '');
	await vscode.workspace.fs.writeFile(dimReadmeUri(recordUri), new TextEncoder().encode(readme.frontMatter + (body ? body + '\n' : '')));
}

/** The `dim-generated` hash in a front matter block, if it has one. */
function generatedHash(frontMatter: string): string | undefined {
	const yaml = frontMatterPattern.exec(frontMatter)?.groups?.yaml ?? '';
	return new RegExp(`^${generatedKey}:[ \\t]*(?<hash>[0-9a-f]+)[ \\t]*$`, 'm').exec(yaml)?.groups?.hash;
}

/**
 * The SHA-256 hex of a README body, as the generator stamps the text it revised: without
 * carriage returns, trailing spaces, or leading and trailing blank lines. Keep in step with
 * the `readmeBase` code in `generateDimDiagram.sh`.
 */
async function revisedHash(body: string): Promise<string> {
	const normalized = body.replace(/\r/g, '').split('\n').map(line => line.replace(/\s+$/, '')).join('\n').replace(/^\n+/, '').replace(/\n+$/, '');
	const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(normalized));
	return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('');
}

/** A short FNV-1a hash of a README's text, ignoring line endings and surrounding blank space. */
function hashText(text: string): string {
	const normalized = text.replace(/\r\n?/g, '\n').trim();
	let hash = 0x811c9dc5;
	for (let i = 0; i < normalized.length; i++) {
		hash ^= normalized.charCodeAt(i);
		hash = Math.imul(hash, 0x01000193);
	}
	return (hash >>> 0).toString(16).padStart(8, '0');
}
