import { CheckboxBuilder, type ModalBuilder } from 'discord.js';
import { z } from 'zod';
import { ids } from '../ids.js';
import {
  label,
  modal,
  parse,
  roleFilter,
  roleIds,
  value,
  values,
  type Parsed,
  type SubmittedFields,
} from './shared.js';

export interface MembersInput {
  autoJoin: boolean;
  trackRoleIds: string[];
}

export function membersModal(input: MembersInput): ModalBuilder {
  return modal(ids.setup.saveMembers(), 'How people join channels', [
    label(
      'Add players automatically',
      new CheckboxBuilder().setCustomId('add').setDefault(input.autoJoin),
      'They can leave any time, and are never added back',
    ),
    label(
      'Only track people with these roles',
      roleFilter('roles', input.trackRoleIds),
      'Leave empty to track everyone. Others can still join games themselves.',
    ),
  ]);
}

// No default for the roles: an absent field must never read as "track everyone".
const schema = z.object({ autoJoin: z.boolean(), trackRoleIds: roleIds });

export function parseMembers(fields: SubmittedFields): Parsed<MembersInput> {
  return parse(schema, {
    autoJoin: value(fields, 'add'),
    trackRoleIds: values(fields, 'roles'),
  });
}
