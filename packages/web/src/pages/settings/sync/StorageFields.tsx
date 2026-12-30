import type { SyncStorageField } from '@claudescope/shared';
import { FIELD_ENV_VAR, type FieldErrors } from './text.js';

export type ConnectionField = Exclude<SyncStorageField, 'download'>;
export type ConnectionValues = Record<ConnectionField, string>;

const LABEL: Record<ConnectionField, string> = {
  name: 'Name',
  endpoint: 'Endpoint',
  bucket: 'Bucket',
  region: 'Region',
  accessKeyId: 'Access key ID',
  caFile: 'Certificate file',
};

const HINT: Partial<Record<ConnectionField, string>> = {
  name: 'Shown only on this machine. Leave empty to use the bucket name.',
  endpoint: 'An http(s) origin without a path.',
  region: 'Leave empty for “auto”.',
  caFile:
    'PEM file of a private certificate authority, such as Caddy’s root.crt. Leave empty for a public certificate.',
};

const REQUIRED: ReadonlySet<ConnectionField> = new Set(['endpoint', 'bucket', 'accessKeyId']);

export interface StorageFieldsProps {
  idPrefix: string;
  values: ConnectionValues;
  dirty?: ReadonlySet<string>;
  envFields?: SyncStorageField[];
  errors: FieldErrors;
  requireAll?: boolean;
  onChange: (field: ConnectionField, value: string) => void;
}

export function StorageFields({
  idPrefix,
  values,
  dirty,
  envFields = [],
  errors,
  requireAll = false,
  onChange,
}: StorageFieldsProps) {
  const field = (key: ConnectionField) => {
    const id = `${idPrefix}-${key}`;
    const fromEnv = envFields.includes(key);
    const envVar = FIELD_ENV_VAR[key];
    const error = errors[key];
    return (
      <div className={dirty?.has(key) ? 'tv-settings__row is-dirty' : 'tv-settings__row'}>
        <div className="tv-settings__row-head">
          <label className="tv-settings__label" htmlFor={id}>
            {LABEL[key]}
          </label>
          {fromEnv ? <span className="tv-settings__badge tv-settings__badge--env">env</span> : null}
          {fromEnv && envVar ? <code className="tv-settings__envvar tv-mono">${envVar}</code> : null}
        </div>
        <input
          id={id}
          type="text"
          className={error ? 'tv-settings__input tv-mono is-invalid' : 'tv-settings__input tv-mono'}
          value={values[key]}
          spellCheck={false}
          autoComplete="off"
          disabled={fromEnv}
          required={requireAll && REQUIRED.has(key)}
          aria-invalid={error ? true : undefined}
          aria-describedby={`${id}-hints`}
          onChange={(e) => onChange(key, e.target.value)}
        />
        <div className="tv-settings__hints" id={`${id}-hints`}>
          {error ? (
            <span className="tv-settings__hint tv-settings__hint--error" role="alert">
              {error}
            </span>
          ) : null}
          {fromEnv ? (
            <span className="tv-settings__hint tv-settings__hint--warn">
              Set by {envVar ? `$${envVar}` : 'an environment variable'} in this process
            </span>
          ) : null}
          {HINT[key] ? <span className="tv-settings__hint">{HINT[key]}</span> : null}
        </div>
      </div>
    );
  };

  return (
    <div className="tv-settings__grid2 tv-settings__grid2--tight">
      {field('name')}
      {field('endpoint')}
      {field('bucket')}
      {field('region')}
      {field('accessKeyId')}
      {field('caFile')}
    </div>
  );
}
