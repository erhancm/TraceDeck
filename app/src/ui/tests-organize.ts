// Organize-existing-views (legacy migration) dialog markup: pure builder for the
// per-group preview list, the unassigned note and the confirm/cancel actions.
// The viewer plans the migration, shows this view and applies the plan on confirm.

import { escHtml } from '../core/format';
import type { Project } from '../types/project';
import type { MigrationGroup, MigrationPlan } from '../state/organizer-migration';
import { testsPlural } from './tests-card';

export interface OrganizeDialogView {
  title: string;
  bodyHtml: string;
  actionsHtml: string;
  wide: boolean;
  /** Groups the plan will create — 0 keeps the confirm button disabled. */
  groupCount: number;
}

/** One preview row: EUT / mode / test name plus standard, range and run/view counts. */
export function organizeGroupHtml(group: MigrationGroup): string {
  const views = group.runs.reduce((sum, run) => sum + Object.keys(run.views).length, 0);
  return '<div class="tg-migration-group"><strong>'
    + escHtml(group.eutName) + ' / ' + escHtml(group.modeName) + ' / ' + escHtml(group.testName) + '</strong>'
    + '<span>' + escHtml(group.standard) + ' · ' + group.rangeMin + '–' + group.rangeMax + ' MHz · '
    + testsPlural(group.runs.length, 'run') + ' · ' + testsPlural(views, 'view') + '</span></div>';
}

/** The whole Organize-existing-views dialog for a planned legacy migration. */
export function organizeDialogView(project: Project, plan: MigrationPlan): OrganizeDialogView {
  let body = '<p class="tg-note">Nothing is moved or deleted: each existing graph is attached to a new EUT / mode / test / run as a view. Review the groups, then confirm. Cancel keeps the project legacy.</p>';
  if (!plan.groups.length) {
    body += '<div class="tg-empty">No graphs could be grouped automatically. Use Manage → Assign existing views to do it by hand.</div>';
  } else {
    body += '<div class="tg-migration-list">' + plan.groups.map(organizeGroupHtml).join('') + '</div>';
  }
  if (plan.unassignedGraphIds.length) {
    body += '<p class="tg-note tg-note-spaced">'
      + testsPlural(plan.unassignedGraphIds.length, 'view')
      + ' cannot be classified automatically and will stay unassigned: '
      + plan.unassignedGraphIds.map((gid) => escHtml(project.graphs[gid] ? project.graphs[gid].name : gid)).join(', ')
      + '.</p>';
  }
  return {
    title: 'Organize existing views',
    bodyHtml: body,
    actionsHtml: '<button class="btn btn-secondary tg-left" type="button" id="tg-organize-cancel">Cancel</button>'
      + '<button class="btn" type="button" id="tg-organize-go" ' + (plan.groups.length ? '' : 'disabled') + '>Create organization</button>',
    wide: true,
    groupCount: plan.groups.length,
  };
}
