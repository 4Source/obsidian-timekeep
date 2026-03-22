import moment, { Moment } from "moment";
import { Store, createStore } from "@/store";
import { TimekeepSettingsTab } from "@/settings-tab";
import {
	defaultSettings,
	TimekeepSettings,
	legacySettingsCompatibility,
} from "@/settings";
import {
	load,
	replaceTimekeepCodeblock,
	extractTimekeepCodeblocks,
} from "@/timekeep/parser";
import {
	isKeepRunning,
	isEntryRunning,
	getRunningEntry,
	getEntryDuration,
	getTotalDuration,
} from "@/timekeep";
import {
	Vault,
	TFile,
	Notice,
	Plugin,
	PluginManifest,
	App as ObsidianApp,
	MarkdownPostProcessorContext,
	setIcon,
} from "obsidian";

import { CustomOutputFormat } from "./output";
import { Timekeep, TimeEntry } from "./timekeep/schema";
import { stopAllTimekeeps } from "./commands/stopAllTimekeeps";
import { stopFileTimekeeps } from "./commands/stopFileTimekeeps";
import { TimekeepMergerModal } from "./views/timekeep-merger-modal";
import { TimekeepLocatorModal } from "./views/timekeep-locator-modal";
import { TimekeepMarkdownView } from "./views/timekeep-markdown-view";

export default class TimekeepPlugin extends Plugin {
	settingsStore: Store<TimekeepSettings>;
	customOutputFormats: Store<Record<string, CustomOutputFormat>>;

	replaceTimekeepCodeblock: (
		timekeep: Timekeep,
		content: string,
		lineStart: number,
		lineEnd: number
	) => string;
	extractTimekeepCodeblocks: (value: string) => Timekeep[];
	isKeepRunning: (timekeep: Timekeep) => boolean;
	isEntryRunning: (entry: TimeEntry) => boolean;
	getRunningEntry: (entries: TimeEntry[]) => TimeEntry | null;
	getEntryDuration: (entry: TimeEntry, currentTime: Moment) => number;
	getTotalDuration: (entries: TimeEntry[], currentTime: Moment) => number;
	stopAllTimekeeps: (vault: Vault, currentTime: Moment) => Promise<number>;
	stopFileTimekeeps: (
		vault: Vault,
		file: TFile,
		currentTime: Moment
	) => Promise<number>;

	constructor(app: ObsidianApp, manifest: PluginManifest) {
		super(app, manifest);

		const saveSettings = this.saveData.bind(this);

		const settingsStore = createStore(defaultSettings);
		const customOutputFormats = createStore({});

		// Subscribe to settings changes to save them
		settingsStore.subscribe(() => {
			saveSettings(settingsStore.getState());
		});

		this.customOutputFormats = customOutputFormats;
		this.settingsStore = settingsStore;

		// Expose API functions
		this.replaceTimekeepCodeblock = replaceTimekeepCodeblock;
		this.extractTimekeepCodeblocks = extractTimekeepCodeblocks;
		this.isKeepRunning = isKeepRunning;
		this.isEntryRunning = isEntryRunning;
		this.getRunningEntry = getRunningEntry;
		this.getEntryDuration = getEntryDuration;
		this.getTotalDuration = getTotalDuration;
		this.stopAllTimekeeps = stopAllTimekeeps;
		this.stopFileTimekeeps = stopFileTimekeeps;
	}

	async onload(): Promise<void> {
		const loadedSettings: TimekeepSettings = Object.assign(
			{},
			defaultSettings,
			await this.loadData()
		);

		legacySettingsCompatibility(loadedSettings);

		// Load saved settings and combine with defaults
		this.settingsStore.setState(loadedSettings);

		this.addSettingTab(new TimekeepSettingsTab(this.app, this));

		this.registerMarkdownCodeBlockProcessor('csv', (source, el, ctx) => {
			const containerEl = el.createEl('div', { cls: 'timekeep-container' });
			const timerEl = containerEl.createEl('div', { cls: 'timekeep-timers' }).createEl('div', { cls: 'timekeep-timer+' })
			timerEl.createEl('span', { cls: 'timekeep-timer-value', text: '30s' })
			timerEl.createEl('span', { cls: 'timekeep-timer-value-small', text: '0.01' })
			timerEl.createEl('span', { text: 'Total' })

			const startAreaEl = containerEl.createEl('div').createEl('form', { cls: 'timekeep-start-area' });
			const nameEl = startAreaEl.createEl('div', { cls: 'timekeep-name-wrapper' })
			nameEl.createEl('label', { text: 'Block Name:' })
			nameEl.createEl('input', { cls: 'timekeep-name', placeholder: 'Example Block', type: 'text', attr: { id: 'timekeepBlockName' } })
			const startButtonEl = startAreaEl.createEl('button', { cls: 'timekeep-start' });
			setIcon(startButtonEl.createEl('div', { attr: { style: 'display: inline-block; line-height: 1; padding: 0px; margin: 0px;' } }), 'play')
			this.registerDomEvent(startButtonEl, 'click', async (ev) => {
				ev.preventDefault();
				ev.stopPropagation();

				const fileSourcePath = ctx.sourcePath;
				const sectionInfo = ctx.getSectionInfo(el);

				// Ensure we actually have a section to write to
				if (sectionInfo === null)
					throw new Error("Section to write did not exist");

				const file = this.app.vault.getFileByPath(fileSourcePath);

				// Ensure the file still exists
				if (file === null) throw new Error("File no longer exists");

				// Replace the stored timekeep block with the new one
				await this.app.vault.process(file, (data) => {
					
					const timekeepJSON = `"Block 15","2026-03-22T19:27:33.564Z","2026-03-22T19:27:35.829Z","null"`;
					const contentStart = sectionInfo.lineStart + 1;
					const contentLength = sectionInfo.lineEnd - contentStart;
					const lines = data.split("\n");
					lines.splice(contentStart + contentLength, 0, timekeepJSON)
					return lines.join("\n");
				});
			});

			const tableEl = containerEl.createEl('div', { attr: { style: "max-height: 600px; overflow-y: auto;" } }).createEl('table', { cls: "timekeep-table" });
			const tableHeadEl = tableEl.createEl('thead', { cls: "timekeep-table-head" }).createEl('tr');
			tableHeadEl.createEl('th', { text: 'Block' });
			tableHeadEl.createEl('th', { text: 'Start time' });
			tableHeadEl.createEl('th', { text: 'End time' });
			tableHeadEl.createEl('th', { text: 'Duration' });
			tableHeadEl.createEl('th', { text: 'Actions' });
			const tableBodyEl = tableEl.createEl('tbody');
			const rows = source.split('\n').filter((row) => row.length > 0);
			for (let i = 0; i < rows.length; i++) {
				const cols = rows[i].split(',');

				const rowEl = tableBodyEl.createEl('tr', { cls: 'timekeep-row' });

				rowEl.createEl('td', { cls: 'timekeep-col timekeep-col--name', attr: { style: "padding-left: 15px;" } }).createEl('span', { cls: 'timekeep-entry-name', title: cols[0] }).createEl('span', { text: cols[0] })
				rowEl.createEl('td', { cls: 'timekeep-col timekeep-col--time' }).createEl('span', { cls: 'timekeep-time', text: cols[1] })
				rowEl.createEl('td', { cls: 'timekeep-col timekeep-col--time' }).createEl('span', { cls: 'timekeep-time', text: cols[2] })
				rowEl.createEl('td', { cls: 'timekeep-col timekeep-col--duration' }).createEl('span', { cls: 'timekeep-time', text: cols[3] })
				const rowActionsEl = rowEl.createEl('td', { cls: 'timekeep-col timekeep-col--actions' }).createEl('div', { cls: 'timekeep-actions-wrapper' })
				setIcon(rowActionsEl.createEl('button', { cls: "timekeep-action" }).createEl('div', { attr: { style: 'display: inline-block; line-height: 1; padding: 0px; margin: 0px;' } }), 'play')
				setIcon(rowActionsEl.createEl('button', { cls: "timekeep-action" }).createEl('div', { attr: { style: 'display: inline-block; line-height: 1; padding: 0px; margin: 0px;' } }), 'edit')
			}

			const actionsEl = containerEl.createEl('div', { cls: 'timekeep-actions' });
			actionsEl.createEl('button', { text: 'Copy Markdown' })
			actionsEl.createEl('button', { text: 'Copy CSV' })
			actionsEl.createEl('button', { text: 'Copy JSON' })
			actionsEl.createEl('button', { text: 'Save PDF' })
		});

		this.registerMarkdownCodeBlockProcessor(
			"timekeep",
			(
				source: string,
				el: HTMLElement,
				context: MarkdownPostProcessorContext
			) => {
				const loadResult = load(source);

				context.addChild(
					new TimekeepMarkdownView(
						el,
						this.app,
						this.settingsStore,
						this.customOutputFormats,
						context,
						loadResult
					)
				);
			}
		);

		this.addCommand({
			id: `insert`,
			name: `Insert Tracker`,
			editorCallback: (e) => {
				e.replaceSelection('\n```timekeep\n{"entries": []}\n```\n');
			},
		});

		this.addCommand({
			id: `find`,
			name: `Find running trackers`,
			callback: () => new TimekeepLocatorModal(this.app).open(),
		});

		this.addCommand({
			id: `create-merged`,
			name: `Create Merged Tracker`,
			callback: () =>
				new TimekeepMergerModal(
					this.app,
					this.settingsStore,
					false
				).open(),
		});

		this.addCommand({
			id: `export-merged-pdf`,
			name: `Export Merged Tracker PDF`,
			callback: () =>
				new TimekeepMergerModal(
					this.app,
					this.settingsStore,
					true
				).open(),
		});

		this.addCommand({
			id: `stop-all-timekeeps`,
			name: `Stop All Running Trackers`,
			callback: () => {
				const currentTime = moment();
				stopAllTimekeeps(this.app.vault, currentTime)
					.then((totalStopped) => {
						if (totalStopped < 1) {
							new Notice("Nothing to stop.", 1500);
							return;
						}

						new Notice(
							`Stopped ${totalStopped} tracker${totalStopped !== 1 ? "s" : ""}`,
							1500
						);
					})
					.catch((error) => {
						let errorMessage = "";
						if (error instanceof Error) {
							errorMessage = error.message;
						} else if (typeof error === "string") {
							errorMessage = error;
						} else {
							error = "Unknown error occurred";
						}

						new Notice(
							"Failed to stop timekeeps: " + errorMessage,
							1500
						);
					});
			},
		});

		this.addCommand({
			id: `stop-current-timekeeps`,
			name: `Stop All Running Trackers (Current File Only)`,
			callback: () => {
				const currentTime = moment();
				const currentFile =
					this.app.workspace.activeEditor?.file ?? null;

				if (currentFile === null) {
					new Notice("No active file detected", 1500);
					return;
				}

				stopFileTimekeeps(this.app.vault, currentFile, currentTime)
					.then((totalStopped) => {
						if (totalStopped < 1) {
							new Notice("Nothing to stop.", 1500);
							return;
						}

						new Notice(
							`Stopped ${totalStopped} tracker${totalStopped !== 1 ? "s" : ""}`,
							1500
						);
					})
					.catch((error) => {
						let errorMessage = "";
						if (error instanceof Error) {
							errorMessage = error.message;
						} else if (typeof error === "string") {
							errorMessage = error;
						} else {
							error = "Unknown error occurred";
						}

						new Notice(
							"Failed to stop timekeeps: " + errorMessage,
							1500
						);
					});
			},
		});
	}

	registerCustomOutputFormat(id: string, format: CustomOutputFormat) {
		this.customOutputFormats.setState((state) => {
			return {
				...state,
				[id]: format,
			};
		});
	}

	unregisterCustomOutputFormat(id: string) {
		this.customOutputFormats.setState((state) => {
			const newState = { ...state };
			delete newState[id];
			return newState;
		});
	}
}
