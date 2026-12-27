/**
 * Every custom ID the views put on a button, select or modal. The router keys handlers by
 * the middle two parts, `gc:<feature>:<action>`, and passes the rest as `args`. Posted
 * messages keep these, so never rename one.
 *
 * Game IDs are `guild_games.id`, except where a name says otherwise. Card IDs are
 * `updates.id`.
 */
import { customId } from '../interactions/customId.js';

const fixed = (feature: string, action: string) => () => customId(feature, action);
const byNumber = (feature: string, action: string) => (n: number) => customId(feature, action, n);
const byState = (feature: string, action: string) => (on: boolean) =>
  customId(feature, action, on ? 'on' : 'off');

export const ids = {
  dir: {
    join: byNumber('dir', 'join'),
    choose: fixed('dir', 'choose'),
    mine: fixed('dir', 'mine'),
    rejoin: byNumber('dir', 'rejoin'),
    undo: byNumber('dir', 'undo'),
    /** Modal. The argument is when it was opened, in milliseconds. */
    saveChoice: byNumber('dir', 'save-choice'),
  },
  my: {
    leave: byNumber('my', 'leave'),
    rejoin: byNumber('my', 'rejoin'),
    /** The argument is what pressing it should set. */
    auto: byState('my', 'auto'),
    /** Opts out from a message everyone sees, so the answer is a new, private one. */
    stop: fixed('my', 'stop'),
  },
  leave: {
    ask: byNumber('leave', 'ask'),
    yes: byNumber('leave', 'yes'),
    no: fixed('leave', 'no'),
  },
  setup: {
    open: fixed('setup', 'open'),
    preview: fixed('setup', 'preview'),
    /** Selects. Values are `games.id` (the catalogue), not `guild_games.id`. */
    now: fixed('setup', 'now'),
    existing: fixed('setup', 'existing'),
    /** Turns "Sort these too" on or off. */
    sortToo: byState('setup', 'sort-too'),
    common: fixed('setup', 'common'),
    switchOn: fixed('setup', 'on'),
    back: fixed('setup', 'back'),
    rules: fixed('setup', 'rules'),
    saveRules: fixed('setup', 'save-rules'),
    members: fixed('setup', 'members'),
    saveMembers: fixed('setup', 'save-members'),
    quiet: fixed('setup', 'quiet'),
    saveQuiet: fixed('setup', 'save-quiet'),
    welcome: byState('setup', 'welcome'),
    customize: fixed('setup', 'customize'),
    intro: fixed('setup', 'intro'),
    saveIntro: fixed('setup', 'save-intro'),
    manage: fixed('setup', 'manage'),
    add: fixed('setup', 'add'),
    saveAdd: fixed('setup', 'save-add'),
    /** Agrees to use an existing channel for a game, which is a `games.id`. */
    adopt: (channelId: string, gameId: number) => customId('setup', 'adopt', channelId, gameId),
    /** Takes the question away. */
    dismiss: fixed('setup', 'dismiss'),
    pause: byState('setup', 'pause'),
    purge: fixed('setup', 'purge'),
    savePurge: fixed('setup', 'save-purge'),
    space: fixed('setup', 'space'),
    /** Makes the directory again after an admin did without it. */
    directory: fixed('setup', 'directory'),
  },
  welcome: { save: fixed('welcome', 'save') },
  /** The 30 day notice before old archives are deleted. The argument is `updates.id`. */
  purge: {
    keep: byNumber('purge', 'keep'),
    keepAll: byNumber('purge', 'keep-all'),
  },
  /** The argument is `updates.id`. */
  problem: {
    recreate: byNumber('problem', 'recreate'),
    stop: byNumber('problem', 'stop'),
  },
  sug: {
    create: byNumber('sug', 'create'),
    later: byNumber('sug', 'later'),
    never: byNumber('sug', 'never'),
    merge: byNumber('sug', 'merge'),
    saveMerge: byNumber('sug', 'save-merge'),
    undo: byNumber('sug', 'undo'),
  },
  mg: {
    open: byNumber('mg', 'open'),
    merge: byNumber('mg', 'merge'),
    saveMerge: byNumber('mg', 'save-merge'),
    archive: byNumber('mg', 'archive'),
    restore: byNumber('mg', 'restore'),
    ignore: byNumber('mg', 'ignore'),
    delete: byNumber('mg', 'delete'),
    saveDelete: byNumber('mg', 'save-delete'),
    edit: byNumber('mg', 'edit'),
    saveEdit: byNumber('mg', 'save-edit'),
    undo: byNumber('mg', 'undo'),
    /** Its place in the category. */
    keepPlace: byNumber('mg', 'keep-place'),
    sortPlace: byNumber('mg', 'sort-place'),
    /** Gives back a channel the server had before. The first asks. */
    reopen: byNumber('mg', 'reopen'),
    reopenYes: byNumber('mg', 'reopen-yes'),
  },
  order: {
    /** On cards, where the argument is `updates.id`. The select's values are channel IDs. */
    keep: byNumber('order', 'keep'),
    sort: byNumber('order', 'sort'),
    some: byNumber('order', 'some'),
    places: byNumber('order', 'places'),
    preview: byNumber('order', 'preview'),
    notNow: byNumber('order', 'not-now'),
    /** In the preview, where the argument is the option. */
    previewKeep: (by: string) => customId('order', 'preview-keep', by),
    previewSorted: (by: string) => customId('order', 'preview-sorted', by),
    begin: (by: string) => customId('order', 'begin', by),
    /** In /setup. */
    change: fixed('order', 'change'),
    saveChange: fixed('order', 'save-change'),
    kept: fixed('order', 'kept'),
    free: fixed('order', 'free'),
    freeAll: fixed('order', 'free-all'),
    category: fixed('order', 'category'),
    saveCategory: fixed('order', 'save-category'),
  },
  /** The card about a channel that is there already. The argument is `updates.id`. */
  exist: {
    use: byNumber('exist', 'use'),
    role: byNumber('exist', 'role'),
    open: byNumber('exist', 'open'),
    fresh: byNumber('exist', 'fresh'),
  },
  /** The card about a category that fills up. The argument is `updates.id`. */
  space: {
    choose: byNumber('space', 'choose'),
    ok: byNumber('space', 'ok'),
  },
  quiet: {
    back: byNumber('quiet', 'back'),
    undo: byNumber('quiet', 'undo'),
  },
};
