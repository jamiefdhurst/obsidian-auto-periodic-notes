import { moment, Notice, type TFile, type WorkspaceLeaf, type App } from 'obsidian';
import { IDailySettings, IPeriodicity, IPeriodicitySettings, ISettings } from '../settings';
import { ObsidianWorkspace } from '../types';
import debug, { error } from '../log';
import {
  DailyNote,
  MonthlyNote,
  PeriodicNote,
  QuarterlyNote,
  WeeklyNote,
  YearlyNote,
} from 'obsidian-periodic-notes-provider';
import { processTemplaterInFile } from '../templater';
import { isCreationDue } from './schedule';

const DEFAULT_WAIT_TIMEOUT: number = 1000;

export default class NotesProvider {
  private waitTimeout: number;
  private workspace: ObsidianWorkspace;
  private workspaceLeaves: Record<string, WorkspaceLeaf[]> = {};
  private app: App;
  private reportedFailures: Set<string> = new Set();

  constructor(workspace: ObsidianWorkspace, app: App, waitTimeout?: number) {
    this.workspace = workspace;
    this.app = app;
    this.waitTimeout = waitTimeout || DEFAULT_WAIT_TIMEOUT;
  }

  async checkAndCreateNotes(settings: ISettings): Promise<void> {
    debug('Checking if any new notes need to be created');
    this.workspaceLeaves = {};

    const notes: [IPeriodicity, PeriodicNote][] = [
      ['yearly', new YearlyNote()],
      ['quarterly', new QuarterlyNote()],
      ['monthly', new MonthlyNote()],
      ['weekly', new WeeklyNote()],
      ['daily', new DailyNote()],
    ];
    for (const [term, cls] of notes) {
      try {
        await this.checkAndCreateSingleNote(
          settings[term],
          cls,
          term,
          settings.alwaysOpen,
          settings.processTemplater
        );
      } catch (err) {
        // Carry on, so that one note failing does not stop the others
        this.reportFailure(term, err);
      }
    }
  }

  private reportFailure(term: IPeriodicity, err: unknown): void {
    const reason = err instanceof Error ? err.message : String(err);
    const message = `Auto Periodic Notes had a problem with your ${term} note: ${reason}`;
    error(message);

    // The same failure is likely to repeat on every check, so only show it once
    if (!this.reportedFailures.has(message)) {
      this.reportedFailures.add(message);
      new Notice(message, 10000);
    }
  }

  private async checkAndCreateSingleNote(
    setting: IPeriodicitySettings,
    cls: PeriodicNote,
    term: IPeriodicity,
    alwaysOpen: boolean,
    processTemplater: boolean
  ): Promise<void> {
    if (setting.available && setting.enabled) {
      debug(`Checking if ${term} note needs to be created`);
      if (!cls.isPresent()) {
        if (term === 'daily' && (setting as IDailySettings).excludeWeekends) {
          const today = moment();
          if (today.format('dd') === 'Sa' || today.format('dd') === 'Su') {
            debug('Not creating new note as it is a weekend');
            return;
          }
        }

        // Notes set to be created later in their period are held back until
        // that day arrives - this is always the current period's note, so
        // nothing about which note gets created changes here
        if (!isCreationDue(term, setting.createOn)) {
          debug(`Not creating new ${term} note yet, as it is not due until later in the period`);
          return;
        }

        debug(`Creating new ${term} note`);
        const newNote: TFile = await cls.create();
        new Notice(`Today's ${term} note has been created.`, 5000);

        await this.handleClose(setting, cls, newNote);
        await this.handleOpen(setting, newNote);

        // Process Templater commands after the note is opened if enabled
        // This ensures the file is active in the editor when Templater processes it
        if (processTemplater) {
          await processTemplaterInFile(this.app, newNote, true);
        }
      } else if (alwaysOpen) {
        debug(
          `Set to always open notes, getting current ${term} note and checking if it needs to be opened`
        );
        // getCurrent returns undefined if the note disappeared since isPresent() was checked
        const existingNote: TFile | undefined = cls.getCurrent();
        if (!existingNote) {
          debug(`No current ${term} note found to open`);
          return;
        }

        await this.handleClose(setting, cls, existingNote);
        await this.handleOpen(setting, existingNote);
      }
    }
  }

  private getOpenWorkspaceLeaves(): Record<string, WorkspaceLeaf[]> {
    if (!Object.keys(this.workspaceLeaves).length) {
      this.workspace.iterateAllLeaves((leaf) => {
        // Background tabs are deferred until shown, and a deferred view does
        // not know its file - the leaf's view state does either way
        const file = leaf.getViewState().state?.file;
        if (typeof file === 'string') {
          (this.workspaceLeaves[file] ??= []).push(leaf);
        }
      });
    }

    return this.workspaceLeaves;
  }

  private async handleClose(
    setting: IPeriodicitySettings,
    cls: PeriodicNote,
    newNote: TFile
  ): Promise<void> {
    if (setting.closeExisting) {
      debug('Checking for any existing notes to close');
      const existingNotes = cls.getAllPaths();
      const toDetach: WorkspaceLeaf[] = [];
      Object.entries(this.getOpenWorkspaceLeaves()).forEach(([file, leaves]) => {
        if (existingNotes.indexOf(file) > -1) {
          toDetach.push(...leaves);
        }
      });

      // Ensure that it won't close anything if the new note is already open - this is to protect against ongoing workspace management
      if (Object.keys(this.getOpenWorkspaceLeaves()).indexOf(newNote.path) === -1) {
        debug('Found ' + toDetach.length + ' tab(s) to close');
        for (const leaf of toDetach) {
          leaf.detach();
        }
      }

      // Ensure that it waits a second for the new tab to have been created if ALL existing leaves have been detached
      await new Promise((resolve) => window.setTimeout(resolve, this.waitTimeout));
    }
  }

  private async handleOpen(setting: IPeriodicitySettings, newNote: TFile): Promise<void> {
    if (setting.open && Object.keys(this.getOpenWorkspaceLeaves()).indexOf(newNote.path) === -1) {
      debug('Opening note in new tab');
      const leaf = this.workspace.getLeaf(true);
      await leaf.openFile(newNote);
      if (setting.pin) {
        debug('Pinning note in new tab');
        leaf.setPinned(true);
      }
    }
  }
}
