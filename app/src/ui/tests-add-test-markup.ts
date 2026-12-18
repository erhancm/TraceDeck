// Add-test dialog markup: pure builders for the step-1 Scope and step-2 Setup
// sections, the dialog title and footer actions. The viewer shows the result,
// wires the data-* controls and keeps the draft in tgUi.addDraft.

import { escHtml } from '../core/format';
import {
  CATEGORY_LABELS,
  CONDUCTORS,
  CONDUCTOR_LABELS,
} from '../core/emission';
import { conductedLimitDefinition } from '../parsers/conducted-limits';
import { VIEW_LABELS, modesForEut, polarityForView, sortedEuts } from '../state/organizer';
import { testTemplateDefaults, testTemplateLabel, testTemplateOrder } from '../state/test-templates';
import { testsOptionHtml } from './tests-card';
import { addTestDialogRoles, type AddTestDraft } from './tests-add-test';
import type { Project, TestPolarity, TestViewKind } from '../types/project';

export interface AddTestDialogView {
  title: string;
  bodyHtml: string;
  actionsHtml: string;
  wide: boolean;
}

function option(value: unknown, label: unknown, selected: unknown, disabled?: boolean): string {
  return testsOptionHtml(value, label, selected, disabled);
}

/** The step-1 Scope section: EUT/mode pickers, optional new-EUT/mode fields, type cards, conductors, template and name. */
export function addTestScopeHtml(draft: AddTestDraft, project: Project): string {
  const d = draft;
  const euts = sortedEuts(project);
  const isNewEut = d.eutId === '__new__';
  const modes = !isNewEut && d.eutId ? modesForEut(project, d.eutId) : [];
  const isNewMode = d.modeId === '__new__' || isNewEut || modes.length === 0;
  const roles = addTestDialogRoles(d.category);
  const roleLabels = roles.map((view) => VIEW_LABELS[view]);
  const categoryLabel = CATEGORY_LABELS[d.category] || 'Radiated';

  let body = '';
  body += '<p class="tg-note">' + (d.category === 'conducted'
    ? 'A test is one mains conductor. Creating it also creates its ' + escHtml(roleLabels.join(' and '))
      + ' views with the standard’s limits already drawn. Each conductor you tick becomes its own test.'
    : 'A test is one planned measurement. Its runs are added later; creating it also creates its two empty '
      + escHtml(roleLabels.join(' and ')) + ' views so Import has somewhere to land.') + '</p>';
  body += '<div class="tg-form-grid">';
  body += '<div class="tg-field"><label for="tg-add-eut">EUT</label><select id="tg-add-eut">'
    + euts.map((eut) => option(eut.id, eut.name + (eut.serial ? ' · ' + eut.serial : ''), d.eutId)).join('')
    + option('__new__', '+ New EUT…', d.eutId)
    + '</select></div>';
  body += '<div class="tg-field"><label for="tg-add-mode">Operating mode</label><select id="tg-add-mode"' + (isNewEut ? ' disabled' : '') + '>'
    + modes.map((mode) => option(mode.id, mode.name, d.modeId)).join('')
    + option('__new__', '+ New mode…', d.modeId)
    + '</select></div>';
  if (isNewEut) {
    body += '<div class="tg-inline-new tg-span2"><div class="tg-form-grid">'
      + '<div class="tg-field"><label for="tg-add-eut-name">EUT name</label><input id="tg-add-eut-name" value="' + escHtml(d.newEutName) + '" placeholder="e.g. iCombi Pro"></div>'
      + '<div class="tg-field"><label for="tg-add-eut-serial">Serial / configuration</label><input id="tg-add-eut-serial" value="' + escHtml(d.newEutSerial) + '"></div>'
      + '<div class="tg-field"><label for="tg-add-eut-model">Model</label><input id="tg-add-eut-model" value="' + escHtml(d.newEutModel) + '"></div>'
      + '<div class="tg-field"><label for="tg-add-eut-customer">Customer</label><input id="tg-add-eut-customer" value="' + escHtml(d.newEutCustomer) + '"></div>'
      + '</div></div>';
  }
  if (isNewMode) {
    body += '<div class="tg-inline-new tg-span2"><div class="tg-form-grid">'
      + '<div class="tg-field"><label for="tg-add-mode-name">Mode name</label><input id="tg-add-mode-name" value="' + escHtml(d.newModeName) + '" placeholder="e.g. Cooking · full load"></div>'
      + '<div class="tg-field"><label for="tg-add-mode-condition">Condition</label><input id="tg-add-mode-condition" value="' + escHtml(d.newModeCondition) + '" placeholder="supply, load, …"></div>'
      + '</div></div>';
  }
  // The type is the first decision the test hangs off: it fixes the views (H/V or the
  // mains conductor), the unit and which limits exist, so it is a pair of cards the
  // reader cannot miss rather than a select tucked into the grid.
  const typeOptions = [
    { value: 'radiated', title: 'Radiated emissions', note: 'Antenna / field strength · Horizontal and Vertical views · dBµV/m' },
    { value: 'conducted', title: 'Conducted emissions', note: 'One mains conductor per test (Line / Neutral / PE) · dBµV' },
  ];
  body += '<div class="tg-field tg-span2"><label id="tg-add-type-label">Test type</label>'
    + '<div class="tg-type-row" role="radiogroup" aria-labelledby="tg-add-type-label">'
    + typeOptions.map((typeOption) => {
      const selected = d.category === typeOption.value;
      return '<label class="tg-type-card" data-selected="' + (selected ? 'true' : 'false') + '">'
        + '<input type="radio" name="tg-add-type" value="' + typeOption.value + '" data-tg-add-type="' + typeOption.value + '"'
        + (selected ? ' checked' : '') + '>'
        + '<span class="tg-type-body"><span class="tg-type-title">' + typeOption.title + '</span>'
        + '<span class="tg-type-note">' + typeOption.note + '</span></span></label>';
    }).join('')
    + '</div></div>';
  if (d.category === 'conducted') {
    body += '<div class="tg-field tg-span2" role="group" aria-labelledby="tg-add-conductors-label"><label id="tg-add-conductors-label">Conductors</label><div class="tg-check-row">'
      + CONDUCTORS.map((conductor) => {
        const checked = (d.conductors || []).indexOf(conductor) !== -1;
        return '<label><input type="checkbox" data-tg-add-conductor="' + conductor + '"'
          + (checked ? ' checked' : '') + '> ' + escHtml(CONDUCTOR_LABELS[conductor]) + '</label>';
      }).join('')
      + '</div></div>';
  }
  body += '<div class="tg-field"><label for="tg-add-template">Template / standard</label><select id="tg-add-template">'
    + testTemplateOrder(d.category).map((key) => {
      return option(key, testTemplateLabel(key, d.category), d.template);
    }).join('')
    + '</select></div>';
  body += '<div class="tg-field"><label for="tg-add-name">Test name</label><input id="tg-add-name" value="' + escHtml(d.name) + '" placeholder="e.g. ' + escHtml(categoryLabel + ' test') + '"></div>';
  body += '<div class="tg-field tg-span2"><label for="tg-add-notes">Comments</label>'
    + '<textarea id="tg-add-notes" placeholder="Anything worth recording with this test — the change under test, the setup, a remark for the report…">' + escHtml(d.notes) + '</textarea></div>';
  body += '</div>';
  return body;
}

/** The step-2 Setup section: range, antenna/distance, detector, limits and expected views. */
export function addTestSetupHtml(draft: AddTestDraft, project: Project): string {
  const d = draft;
  const roles = addTestDialogRoles(d.category);
  const categoryLabel = CATEGORY_LABELS[d.category] || 'Radiated';
  const t = testTemplateDefaults(d.template, d.category);
  const limits: Record<string, string> = {};
  Object.keys(project.graphs).forEach((gid) => {
    Object.keys(project.graphs[gid].limits || {}).forEach((key) => {
      const def = project.graphs[gid].limits[key] as { label?: string } | null | undefined;
      if (def && def.label) limits[key] = def.label;
    });
  });
  if (t.limitKey && t.name && !limits[t.limitKey]) limits[t.limitKey] = t.standard || t.name;

  let body = '';
  const euts = project.euts || {};
  const modes = project.modes || {};
  body += '<p class="tg-note">' + escHtml(categoryLabel) + ' · ' + escHtml(d.newEutName || (euts[d.eutId] ? euts[d.eutId].name : 'EUT'))
    + ' / ' + escHtml(d.newModeName || (modes[d.modeId] ? modes[d.modeId].name : 'Mode')) + '</p>';
  body += '<div class="tg-form-grid">'
    + '<div class="tg-field"><label for="tg-add-range-min">Range min (MHz)</label><input id="tg-add-range-min" type="number" step="any" value="' + escHtml(d.rangeMin) + '"></div>'
    + '<div class="tg-field"><label for="tg-add-range-max">Range max (MHz)</label><input id="tg-add-range-max" type="number" step="any" value="' + escHtml(d.rangeMax) + '"></div>'
    + '<div class="tg-field"><label for="tg-add-antenna">' + (d.category === 'conducted' ? 'LISN / transducer' : 'Antenna') + '</label><input id="tg-add-antenna" value="' + escHtml(d.antenna) + '"></div>';
  if (d.category !== 'conducted') {
    body += '<div class="tg-field"><label for="tg-add-distance">Distance</label><input id="tg-add-distance" value="' + escHtml(d.distance) + '"></div>';
  }
  body += '<div class="tg-field"><label for="tg-add-detector">Detector</label><select id="tg-add-detector">'
    + ['QP', 'Peak', 'Average', 'RMS'].map((v) => option(v, v, d.detector)).join('')
    + '</select></div>';
  if (d.category === 'conducted') {
    // The template brings one limit per detector, attached to each view as it is
    // created — there is no single "Limit" to pick here.
    const laneLimits = Object.keys(d.limits || {}).map((view) => {
      const def = conductedLimitDefinition(d.limits[view]);
      return def ? VIEW_LABELS[view as TestViewKind] + ': ' + def.label : null;
    }).filter(Boolean);
    body += '<div class="tg-field" role="group" aria-labelledby="tg-add-limit-per-view-label"><label id="tg-add-limit-per-view-label">Limit per view</label><div class="tg-note">'
      + (laneLimits.length ? laneLimits.map(escHtml).join('<br>') : 'None — choose a standard template.')
      + '</div></div>';
  } else {
    body += '<div class="tg-field"><label for="tg-add-limit">Limit</label><select id="tg-add-limit"><option value="">No limit</option>'
      + Object.keys(limits).map((key) => option(key, limits[key], d.limitKey)).join('')
      + '</select></div>';
  }
  body += '<div class="tg-field tg-span2" role="group" aria-labelledby="tg-add-expected-views-label"><label id="tg-add-expected-views-label">Expected views</label><div class="tg-check-row">'
    + roles.map((view) => {
      const polarity = polarityForView(view) as TestPolarity;
      const checked = d.expectedPols.indexOf(polarity) !== -1;
      return '<label><input type="checkbox" data-tg-add-pol="' + escHtml(polarity) + '"' + (checked ? ' checked' : '') + '> ' + escHtml(VIEW_LABELS[view]) + '</label>';
    }).join('')
    + '</div></div>'
    + '</div>';
  return body;
}

/** The whole Add-test dialog view for the draft's current step: title, body, footer actions. */
export function addTestDialogView(draft: AddTestDraft, project: Project): AddTestDialogView {
  if (draft.step === 1) {
    return {
      title: 'Add test · 1 of 2 · Scope',
      bodyHtml: addTestScopeHtml(draft, project),
      actionsHtml: '<button class="btn btn-secondary tg-left" type="button" id="tg-add-cancel">Cancel</button>'
        + '<button class="btn" type="button" id="tg-add-next">Next: setup →</button>',
      wide: true,
    };
  }
  return {
    title: 'Add test · 2 of 2 · Setup',
    bodyHtml: addTestSetupHtml(draft, project),
    actionsHtml: '<button class="btn btn-secondary tg-left" type="button" id="tg-add-back">← Back</button>'
      + '<button class="btn btn-secondary" type="button" id="tg-add-cancel">Cancel</button>'
      + '<button class="btn" type="button" id="tg-add-create">Create test</button>',
    wide: true,
  };
}
