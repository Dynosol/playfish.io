// A small Firestore client over the REST API, implementing the subset of the firebase-admin
// Firestore API that functions/src uses. firebase-admin needs Node + gRPC and can't run on
// Cloudflare Workers; this runs anywhere fetch and WebCrypto exist (Workers, Node 18+).

export type DocumentData = { [field: string]: any }; // eslint-disable-line @typescript-eslint/no-explicit-any

export interface FirestoreConfig {
  projectId: string;
  /** host:port of the Firestore emulator; when set, requests go there as the admin "owner" */
  emulatorHost?: string;
  /** OAuth access token for a service account with Firestore access (not used with the emulator) */
  getAccessToken?: () => Promise<string>;
}

let config: FirestoreConfig | null = null;
let instance: Firestore | null = null;

export const configureFirestore = (next: FirestoreConfig): void => {
  config = next;
};

const getConfig = (): FirestoreConfig => {
  if (config) return config;
  // Node (tests, scripts): pick up the emulator the same way firebase-admin does
  const env = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.env;
  if (env?.FIRESTORE_EMULATOR_HOST) {
    config = {
      projectId: env.GCLOUD_PROJECT || env.GOOGLE_CLOUD_PROJECT || 'demo-project',
      emulatorHost: env.FIRESTORE_EMULATOR_HOST,
    };
    return config;
  }
  throw new Error('Firestore is not configured');
};

export const getFirestore = (): Firestore => (instance ??= new Firestore());

// ---------------------------------------------------------------------------------------------
// Errors: same numeric gRPC codes firebase-admin uses (handlers check e.g. code 5 / 6)

const GRPC_CODES: Record<string, number> = {
  OK: 0, CANCELLED: 1, UNKNOWN: 2, INVALID_ARGUMENT: 3, DEADLINE_EXCEEDED: 4, NOT_FOUND: 5,
  ALREADY_EXISTS: 6, PERMISSION_DENIED: 7, RESOURCE_EXHAUSTED: 8, FAILED_PRECONDITION: 9,
  ABORTED: 10, OUT_OF_RANGE: 11, UNIMPLEMENTED: 12, INTERNAL: 13, UNAVAILABLE: 14,
  DATA_LOSS: 15, UNAUTHENTICATED: 16,
};

export class FirestoreError extends Error {
  constructor(readonly code: number, readonly status: string, message: string) {
    super(`${code} ${status}: ${message}`);
    this.name = 'FirestoreError';
  }
}

// ---------------------------------------------------------------------------------------------
// Values

export class Timestamp {
  readonly _seconds: number;
  readonly _nanoseconds: number;

  constructor(seconds: number, nanoseconds: number) {
    this._seconds = seconds;
    this._nanoseconds = nanoseconds;
  }

  static now(): Timestamp { return Timestamp.fromMillis(Date.now()); }
  static fromDate(date: Date): Timestamp { return Timestamp.fromMillis(date.getTime()); }
  static fromMillis(ms: number): Timestamp {
    const seconds = Math.floor(ms / 1000);
    return new Timestamp(seconds, Math.round((ms - seconds * 1000) * 1e6));
  }
  static _fromRfc3339(value: string): Timestamp {
    const match = /^(.*?)(?:\.(\d+))?Z$/.exec(value);
    if (!match) return Timestamp.fromMillis(Date.parse(value));
    const seconds = Math.floor(Date.parse(`${match[1]}Z`) / 1000);
    const nanos = match[2] ? Number(match[2].padEnd(9, '0').slice(0, 9)) : 0;
    return new Timestamp(seconds, nanos);
  }

  get seconds(): number { return this._seconds; }
  get nanoseconds(): number { return this._nanoseconds; }
  toMillis(): number { return this._seconds * 1000 + Math.floor(this._nanoseconds / 1e6); }
  toDate(): Date { return new Date(this.toMillis()); }
  isEqual(other: Timestamp): boolean {
    return other instanceof Timestamp && other._seconds === this._seconds && other._nanoseconds === this._nanoseconds;
  }
  _toRfc3339(): string {
    const base = new Date(this._seconds * 1000).toISOString().slice(0, 19);
    return `${base}.${String(this._nanoseconds).padStart(9, '0')}Z`;
  }
}

type TransformKind = 'serverTimestamp' | 'increment' | 'delete' | 'arrayUnion' | 'arrayRemove';

export class FieldValue {
  protected constructor(readonly _kind: TransformKind, readonly _operand?: unknown) {}
  static serverTimestamp(): FieldValue { return new FieldValue('serverTimestamp'); }
  static increment(n: number): FieldValue { return new FieldValue('increment', n); }
  static delete(): FieldValue { return new FieldValue('delete'); }
  static arrayUnion(...elements: unknown[]): FieldValue { return new FieldValue('arrayUnion', elements); }
  static arrayRemove(...elements: unknown[]): FieldValue { return new FieldValue('arrayRemove', elements); }
}

type RestValue = Record<string, unknown>;
type RestFields = Record<string, RestValue>;

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value) &&
  !(value instanceof Timestamp) && !(value instanceof Date) && !(value instanceof FieldValue) &&
  !(value instanceof DocumentReference) && !(value instanceof Uint8Array);

const encodeValue = (value: unknown, path: string): RestValue => {
  if (value === null) return { nullValue: null };
  if (value === undefined) {
    throw new Error(`Cannot use "undefined" as a Firestore value (found in field "${path}").`);
  }
  if (typeof value === 'boolean') return { booleanValue: value };
  if (typeof value === 'number') {
    if (Number.isSafeInteger(value)) return { integerValue: String(value) };
    return { doubleValue: Number.isFinite(value) ? value : String(value) };
  }
  if (typeof value === 'bigint') return { integerValue: value.toString() };
  if (typeof value === 'string') return { stringValue: value };
  if (value instanceof Timestamp) return { timestampValue: value._toRfc3339() };
  if (value instanceof Date) return { timestampValue: Timestamp.fromDate(value)._toRfc3339() };
  if (value instanceof DocumentReference) return { referenceValue: value._name() };
  if (value instanceof Uint8Array) return { bytesValue: btoa(String.fromCharCode(...value)) };
  if (value instanceof FieldValue) {
    throw new Error(`FieldValue.${value._kind}() is not allowed inside an array (found in field "${path}").`);
  }
  if (Array.isArray(value)) {
    return { arrayValue: { values: value.map((item, i) => encodeValue(item, `${path}.${i}`)) } };
  }
  if (typeof value === 'object') {
    const fields: RestFields = {};
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
      fields[key] = encodeValue(item, path ? `${path}.${key}` : key);
    }
    return { mapValue: { fields } };
  }
  throw new Error(`Unsupported Firestore value in field "${path}": ${typeof value}`);
};

const decodeValue = (value: RestValue): unknown => {
  if ('nullValue' in value) return null;
  if ('booleanValue' in value) return value.booleanValue;
  if ('integerValue' in value) return Number(value.integerValue);
  if ('doubleValue' in value) return Number(value.doubleValue);
  if ('timestampValue' in value) return Timestamp._fromRfc3339(value.timestampValue as string);
  if ('stringValue' in value) return value.stringValue;
  if ('bytesValue' in value) {
    return Uint8Array.from(atob(value.bytesValue as string), c => c.charCodeAt(0));
  }
  if ('referenceValue' in value) {
    const name = value.referenceValue as string;
    return getFirestore().doc(name.slice(name.indexOf('/documents/') + '/documents/'.length));
  }
  if ('geoPointValue' in value) return value.geoPointValue;
  if ('arrayValue' in value) {
    const values = ((value.arrayValue as { values?: RestValue[] }).values ?? []);
    return values.map(decodeValue);
  }
  if ('mapValue' in value) return decodeFields((value.mapValue as { fields?: RestFields }).fields ?? {});
  throw new Error(`Unknown Firestore value: ${JSON.stringify(value)}`);
};

const decodeFields = (fields: RestFields): DocumentData => {
  const out: DocumentData = {};
  for (const [key, value] of Object.entries(fields)) out[key] = decodeValue(value);
  return out;
};

// Field paths: segments that aren't plain identifiers (e.g. "0" in historicalScores.0, or uids
// starting with a digit) must be backquoted in masks and transforms.
const SIMPLE_SEGMENT = /^[a-zA-Z_][a-zA-Z_0-9]*$/;
const quoteSegment = (segment: string): string =>
  SIMPLE_SEGMENT.test(segment) ? segment : `\`${segment.replace(/\\/g, '\\\\').replace(/`/g, '\\`')}\``;
const fieldPathString = (segments: string[]): string => segments.map(quoteSegment).join('.');

interface RestTransform { fieldPath: string; [op: string]: unknown }

const toTransform = (segments: string[], value: FieldValue): RestTransform => {
  const fieldPath = fieldPathString(segments);
  switch (value._kind) {
    case 'serverTimestamp': return { fieldPath, setToServerValue: 'REQUEST_TIME' };
    case 'increment': return { fieldPath, increment: encodeValue(value._operand, fieldPath) };
    case 'arrayUnion':
      return { fieldPath, appendMissingElements: { values: (value._operand as unknown[]).map(v => encodeValue(v, fieldPath)) } };
    case 'arrayRemove':
      return { fieldPath, removeAllFromArray: { values: (value._operand as unknown[]).map(v => encodeValue(v, fieldPath)) } };
    default: throw new Error(`Unexpected transform ${value._kind}`);
  }
};

interface EncodedWrite {
  fields: RestFields;
  mask: string[][]; // field paths written (merge/update)
  transforms: RestTransform[];
}

// Encodes a nested object for set()/create(), collecting sentinels as transforms (or, for
// FieldValue.delete() in merge mode, as masked paths without a value).
const encodeObjectForWrite = (
  data: Record<string, unknown>, prefix: string[], out: EncodedWrite, merge: boolean
): RestFields => {
  const fields: RestFields = {};
  for (const [key, value] of Object.entries(data)) {
    const path = [...prefix, key];
    if (value instanceof FieldValue) {
      if (value._kind === 'delete') {
        if (!merge) throw new Error('FieldValue.delete() can only be used with update() or set() with {merge: true}.');
        out.mask.push(path);
      } else {
        out.transforms.push(toTransform(path, value));
      }
    } else if (isPlainObject(value)) {
      const nested = encodeObjectForWrite(value, path, out, merge);
      if (merge && Object.keys(value).length === 0) out.mask.push(path);
      // Only materialize the map if it has real fields (or is intentionally empty)
      if (Object.keys(nested).length > 0 || Object.keys(value).length === 0 || !merge) {
        fields[key] = { mapValue: { fields: nested } };
      }
    } else {
      fields[key] = encodeValue(value, path.join('.'));
      if (merge) out.mask.push(path);
    }
  }
  return fields;
};

const setNested = (fields: RestFields, segments: string[], value: RestValue): void => {
  let current = fields;
  for (const segment of segments.slice(0, -1)) {
    const existing = current[segment] as { mapValue?: { fields: RestFields } } | undefined;
    if (!existing?.mapValue) current[segment] = { mapValue: { fields: {} } };
    current = (current[segment] as { mapValue: { fields: RestFields } }).mapValue.fields;
  }
  current[segments[segments.length - 1]] = value;
};

const encodeUpdate = (data: Record<string, unknown>): EncodedWrite => {
  const out: EncodedWrite = { fields: {}, mask: [], transforms: [] };
  for (const [key, value] of Object.entries(data)) {
    const segments = key.split('.');
    if (value instanceof FieldValue) {
      if (value._kind === 'delete') out.mask.push(segments);
      else out.transforms.push(toTransform(segments, value));
    } else if (isPlainObject(value)) {
      // The whole map is replaced; sentinels nested inside still become transforms
      const nested = encodeObjectForWrite(value, segments, { fields: {}, mask: [], transforms: out.transforms }, false);
      setNested(out.fields, segments, { mapValue: { fields: nested } });
      out.mask.push(segments);
    } else {
      setNested(out.fields, segments, encodeValue(value, key));
      out.mask.push(segments);
    }
  }
  return out;
};

type Write = Record<string, unknown>;

// ---------------------------------------------------------------------------------------------
// References, queries, snapshots

const AUTO_ID_CHARS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
const autoId = (): string => {
  const bytes = crypto.getRandomValues(new Uint8Array(40));
  let id = '';
  for (const byte of bytes) {
    if (byte < 248) id += AUTO_ID_CHARS[byte % 62]; // rejection sampling keeps it uniform
    if (id.length === 20) break;
  }
  return id.length === 20 ? id : autoId();
};

export class DocumentReference {
  constructor(readonly firestore: Firestore, readonly path: string) {}

  get id(): string { return this.path.slice(this.path.lastIndexOf('/') + 1); }
  get parent(): CollectionReference { return new CollectionReference(this.firestore, this.path.slice(0, this.path.lastIndexOf('/'))); }
  collection(collectionPath: string): CollectionReference {
    return new CollectionReference(this.firestore, `${this.path}/${collectionPath}`);
  }
  isEqual(other: DocumentReference): boolean { return other instanceof DocumentReference && other.path === this.path; }
  _name(): string { return `${this.firestore._documentsRoot()}/${this.path}`; }

  async get(): Promise<DocumentSnapshot> {
    const [snap] = await this.firestore._batchGet([this]);
    return snap;
  }
  async create(data: DocumentData): Promise<WriteResult> { return (await this.firestore.batch().create(this, data).commit())[0]; }
  async set(data: DocumentData, options?: { merge?: boolean }): Promise<WriteResult> {
    return (await this.firestore.batch().set(this, data, options).commit())[0];
  }
  async update(data: DocumentData): Promise<WriteResult> { return (await this.firestore.batch().update(this, data).commit())[0]; }
  async delete(): Promise<WriteResult> { return (await this.firestore.batch().delete(this).commit())[0]; }
}

type WhereOp = '<' | '<=' | '==' | '!=' | '>=' | '>' | 'array-contains' | 'in' | 'not-in' | 'array-contains-any';
const OPERATORS: Record<WhereOp, string> = {
  '<': 'LESS_THAN', '<=': 'LESS_THAN_OR_EQUAL', '==': 'EQUAL', '!=': 'NOT_EQUAL',
  '>=': 'GREATER_THAN_OR_EQUAL', '>': 'GREATER_THAN', 'array-contains': 'ARRAY_CONTAINS',
  'in': 'IN', 'not-in': 'NOT_IN', 'array-contains-any': 'ARRAY_CONTAINS_ANY',
};

export class Query {
  constructor(
    readonly firestore: Firestore,
    readonly _collectionPath: string,
    readonly _filters: Record<string, unknown>[] = [],
    readonly _limit?: number,
  ) {}

  where(field: string, op: WhereOp, value: unknown): Query {
    const fieldRef = { fieldPath: fieldPathString(field.split('.')) };
    let filter: Record<string, unknown>;
    if ((op === '==' || op === '!=') && (value === null || (typeof value === 'number' && Number.isNaN(value)))) {
      const kind = value === null ? 'NULL' : 'NAN';
      filter = { unaryFilter: { field: fieldRef, op: op === '==' ? `IS_${kind}` : `IS_NOT_${kind}` } };
    } else {
      if (!(op in OPERATORS)) throw new Error(`Unsupported where operator: ${op}`);
      filter = { fieldFilter: { field: fieldRef, op: OPERATORS[op], value: encodeValue(value, field) } };
    }
    return new Query(this.firestore, this._collectionPath, [...this._filters, filter], this._limit);
  }

  limit(n: number): Query { return new Query(this.firestore, this._collectionPath, this._filters, n); }

  get(): Promise<QuerySnapshot> { return this.firestore._runQuery(this); }

  _parentName(): string {
    const slash = this._collectionPath.lastIndexOf('/');
    const root = this.firestore._documentsRoot();
    return slash === -1 ? root : `${root}/${this._collectionPath.slice(0, slash)}`;
  }

  _structuredQuery(): Record<string, unknown> {
    const collectionId = this._collectionPath.slice(this._collectionPath.lastIndexOf('/') + 1);
    const query: Record<string, unknown> = { from: [{ collectionId }] };
    if (this._filters.length === 1) query.where = this._filters[0];
    if (this._filters.length > 1) query.where = { compositeFilter: { op: 'AND', filters: this._filters } };
    if (this._limit !== undefined) query.limit = this._limit;
    return query;
  }
}

export class CollectionReference extends Query {
  constructor(firestore: Firestore, readonly path: string) {
    super(firestore, path);
  }
  get id(): string { return this.path.slice(this.path.lastIndexOf('/') + 1); }
  get parent(): DocumentReference | null {
    const slash = this.path.lastIndexOf('/');
    return slash === -1 ? null : new DocumentReference(this.firestore, this.path.slice(0, slash));
  }
  doc(documentPath?: string): DocumentReference {
    return new DocumentReference(this.firestore, `${this.path}/${documentPath ?? autoId()}`);
  }
  async add(data: DocumentData): Promise<DocumentReference> {
    const ref = this.doc();
    await ref.create(data);
    return ref;
  }
}

export interface WriteResult { writeTime: Timestamp }

export class DocumentSnapshot {
  constructor(
    readonly ref: DocumentReference,
    private readonly _fields: RestFields | undefined,
    readonly createTime?: Timestamp,
    readonly updateTime?: Timestamp,
    readonly readTime?: Timestamp,
  ) {}

  get exists(): boolean { return this._fields !== undefined; }
  get id(): string { return this.ref.id; }
  data(): DocumentData | undefined { return this._fields === undefined ? undefined : decodeFields(this._fields); }
  get(fieldPath: string): unknown {
    let value: unknown = this.data();
    for (const segment of fieldPath.split('.')) {
      if (value === null || typeof value !== 'object') return undefined;
      value = (value as Record<string, unknown>)[segment];
    }
    return value;
  }
}

export class QueryDocumentSnapshot extends DocumentSnapshot {
  data(): DocumentData { return super.data() as DocumentData; }
}

export class QuerySnapshot {
  constructor(readonly query: Query, readonly docs: QueryDocumentSnapshot[]) {}
  get size(): number { return this.docs.length; }
  get empty(): boolean { return this.docs.length === 0; }
  forEach(callback: (doc: QueryDocumentSnapshot) => void): void { this.docs.forEach(callback); }
}

// ---------------------------------------------------------------------------------------------
// Writes

const buildWrite = (
  type: 'set' | 'merge' | 'create' | 'update' | 'delete', ref: DocumentReference, data?: DocumentData
): Write => {
  const name = ref._name();
  if (type === 'delete') return { delete: name };

  const encoded: EncodedWrite = type === 'update'
    ? encodeUpdate(data as Record<string, unknown>)
    : (() => {
      const out: EncodedWrite = { fields: {}, mask: [], transforms: [] };
      out.fields = encodeObjectForWrite(data as Record<string, unknown>, [], out, type === 'merge');
      return out;
    })();

  const write: Write = { update: { name, fields: encoded.fields } };
  if (type === 'merge' || type === 'update') {
    write.updateMask = { fieldPaths: encoded.mask.map(fieldPathString) };
  }
  if (encoded.transforms.length > 0) write.updateTransforms = encoded.transforms;
  if (type === 'create') write.currentDocument = { exists: false };
  if (type === 'update') write.currentDocument = { exists: true };
  return write;
};

export class WriteBatch {
  private readonly writes: Write[] = [];
  constructor(private readonly firestore: Firestore) {}

  create(ref: DocumentReference, data: DocumentData): this { this.writes.push(buildWrite('create', ref, data)); return this; }
  set(ref: DocumentReference, data: DocumentData, options?: { merge?: boolean }): this {
    this.writes.push(buildWrite(options?.merge ? 'merge' : 'set', ref, data));
    return this;
  }
  update(ref: DocumentReference, data: DocumentData): this { this.writes.push(buildWrite('update', ref, data)); return this; }
  delete(ref: DocumentReference): this { this.writes.push(buildWrite('delete', ref)); return this; }
  commit(): Promise<WriteResult[]> { return this.firestore._commit(this.writes); }
}

// ---------------------------------------------------------------------------------------------
// Transactions

type ReadOptions = { transaction: string } | { newTransaction: { readWrite: { retryTransaction?: string } } };

export class Transaction {
  private readonly writes: Write[] = [];
  private transactionId: Promise<string> | null = null;

  constructor(private readonly firestore: Firestore, private readonly retryOf?: string) {}

  // The first read starts the transaction; concurrent reads wait for its id.
  private async read<T>(run: (options: ReadOptions) => Promise<{ result: T; transaction?: string }>): Promise<T> {
    if (this.writes.length > 0) {
      throw new Error('Firestore transactions require all reads to be executed before all writes.');
    }
    if (this.transactionId) {
      const transaction = await this.transactionId;
      return (await run({ transaction })).result;
    }
    let resolveId!: (id: string) => void;
    let rejectId!: (error: unknown) => void;
    this.transactionId = new Promise<string>((resolve, reject) => { resolveId = resolve; rejectId = reject; });
    this.transactionId.catch(() => {});
    try {
      const readWrite = this.retryOf ? { retryTransaction: this.retryOf } : {};
      const { result, transaction } = await run({ newTransaction: { readWrite } });
      if (!transaction) throw new Error('Firestore did not return a transaction id');
      resolveId(transaction);
      return result;
    } catch (error) {
      rejectId(error);
      throw error;
    }
  }

  get(ref: DocumentReference): Promise<DocumentSnapshot>;
  get(query: Query): Promise<QuerySnapshot>;
  get(refOrQuery: DocumentReference | Query): Promise<DocumentSnapshot | QuerySnapshot> {
    if (refOrQuery instanceof DocumentReference) {
      return this.read(async options => {
        const { snapshots, transaction } = await this.firestore._batchGetRaw([refOrQuery], options);
        return { result: snapshots[0], transaction };
      });
    }
    return this.read(options => this.firestore._runQueryRaw(refOrQuery, options));
  }

  getAll(...refs: DocumentReference[]): Promise<DocumentSnapshot[]> {
    return this.read(async options => {
      const { snapshots, transaction } = await this.firestore._batchGetRaw(refs, options);
      return { result: snapshots, transaction };
    });
  }

  create(ref: DocumentReference, data: DocumentData): this { this.writes.push(buildWrite('create', ref, data)); return this; }
  set(ref: DocumentReference, data: DocumentData, options?: { merge?: boolean }): this {
    this.writes.push(buildWrite(options?.merge ? 'merge' : 'set', ref, data));
    return this;
  }
  update(ref: DocumentReference, data: DocumentData): this { this.writes.push(buildWrite('update', ref, data)); return this; }
  delete(ref: DocumentReference): this { this.writes.push(buildWrite('delete', ref)); return this; }

  async _id(): Promise<string | undefined> {
    if (!this.transactionId) return undefined;
    try { return await this.transactionId; } catch { return undefined; }
  }

  async _commit(): Promise<void> {
    const transaction = await this._id();
    if (!transaction && this.writes.length === 0) return;
    await this.firestore._commit(this.writes, transaction);
  }

  // Releases the locks taken by reads when the update function throws
  async _rollback(): Promise<void> {
    const transaction = await this._id();
    if (!transaction) return;
    try {
      await this.firestore._request('POST', `${this.firestore._documentsRoot()}:rollback`, { transaction });
    } catch {
      // The transaction expires on its own; nothing else to do
    }
  }
}

const RETRYABLE = new Set([GRPC_CODES.ABORTED, GRPC_CODES.UNAVAILABLE]);
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

// ---------------------------------------------------------------------------------------------
// Firestore

export class Firestore {
  collection(collectionPath: string): CollectionReference { return new CollectionReference(this, collectionPath); }
  doc(documentPath: string): DocumentReference { return new DocumentReference(this, documentPath); }
  batch(): WriteBatch { return new WriteBatch(this); }
  settings(): void {}

  getAll(...refs: DocumentReference[]): Promise<DocumentSnapshot[]> { return this._batchGet(refs); }

  async runTransaction<T>(
    updateFunction: (transaction: Transaction) => Promise<T>, options?: { maxAttempts?: number }
  ): Promise<T> {
    const maxAttempts = options?.maxAttempts ?? 5;
    let lastError: unknown;
    let retryOf: string | undefined;
    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      if (attempt > 0) await sleep(Math.min(1000, 50 * 2 ** attempt) * (0.5 + Math.random()));
      const transaction = new Transaction(this, retryOf);
      let result: T;
      try {
        result = await updateFunction(transaction);
      } catch (error) {
        await transaction._rollback();
        if (error instanceof FirestoreError && RETRYABLE.has(error.code)) {
          lastError = error;
          retryOf = await transaction._id();
          continue;
        }
        throw error;
      }
      try {
        await transaction._commit();
        return result;
      } catch (error) {
        if (error instanceof FirestoreError && RETRYABLE.has(error.code)) {
          lastError = error;
          retryOf = await transaction._id();
          continue;
        }
        throw error;
      }
    }
    throw lastError;
  }

  // Deletes a document and everything under it (all nested subcollections)
  async recursiveDelete(ref: DocumentReference | CollectionReference): Promise<void> {
    const isDoc = ref instanceof DocumentReference;
    const parent = isDoc ? ref._name() : (ref.parent ? ref.parent._name() : this._documentsRoot());
    const from = isDoc ? [{ allDescendants: true }] : [{ collectionId: ref.id, allDescendants: true }];
    const results = await this._request('POST', `${parent}:runQuery`, {
      structuredQuery: { from, select: { fields: [{ fieldPath: '__name__' }] } },
    }) as Array<{ document?: { name: string } }>;
    const names = results.flatMap(r => (r.document ? [r.document.name] : []));
    // A collection query from the parent matches same-named collections deeper down too; keep
    // only paths inside the target collection
    const prefix = isDoc ? null : `${(ref as CollectionReference).parent ? `${(ref as CollectionReference).parent!._name()}` : this._documentsRoot()}/${ref.id}/`;
    const targets = prefix ? names.filter(name => name.startsWith(prefix)) : names;
    if (isDoc) targets.push(ref._name());
    for (let i = 0; i < targets.length; i += 500) {
      await this._commit(targets.slice(i, i + 500).map(name => ({ delete: name })));
    }
  }

  // --- REST plumbing -------------------------------------------------------------------------

  _documentsRoot(): string {
    return `projects/${getConfig().projectId}/databases/(default)/documents`;
  }

  async _request(method: string, resource: string, body?: unknown): Promise<unknown> {
    const cfg = getConfig();
    const base = cfg.emulatorHost ? `http://${cfg.emulatorHost}/v1` : 'https://firestore.googleapis.com/v1';
    let token = 'owner'; // the emulator treats "Bearer owner" as an admin
    if (!cfg.emulatorHost) {
      if (!cfg.getAccessToken) throw new Error('Firestore credentials are not configured');
      token = await cfg.getAccessToken();
    }
    const response = await fetch(`${base}/${resource}`, {
      method,
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await response.text();
    const json = text ? JSON.parse(text) : {};
    const error = (Array.isArray(json) ? json.find(item => item?.error)?.error : json?.error) as
      { status?: string; message?: string } | undefined;
    if (!response.ok || error) {
      const status = error?.status ?? 'UNKNOWN';
      throw new FirestoreError(GRPC_CODES[status] ?? GRPC_CODES.UNKNOWN, status, error?.message ?? `HTTP ${response.status}`);
    }
    return json;
  }

  async _batchGetRaw(
    refs: DocumentReference[], options?: ReadOptions
  ): Promise<{ snapshots: DocumentSnapshot[]; transaction?: string }> {
    if (refs.length === 0) return { snapshots: [] };
    const results = await this._request('POST', `${this._documentsRoot()}:batchGet`, {
      documents: refs.map(ref => ref._name()),
      ...options,
    }) as Array<{
      found?: { name: string; fields?: RestFields; createTime: string; updateTime: string };
      missing?: string; readTime?: string; transaction?: string;
    }>;
    const byName = new Map<string, DocumentSnapshot>();
    let transaction: string | undefined;
    for (const result of results) {
      if (result.transaction) transaction = result.transaction;
      const readTime = result.readTime ? Timestamp._fromRfc3339(result.readTime) : undefined;
      if (result.found) {
        const ref = refs.find(r => r._name() === result.found!.name)!;
        byName.set(result.found.name, new DocumentSnapshot(
          ref, result.found.fields ?? {}, Timestamp._fromRfc3339(result.found.createTime),
          Timestamp._fromRfc3339(result.found.updateTime), readTime,
        ));
      } else if (result.missing) {
        const ref = refs.find(r => r._name() === result.missing)!;
        byName.set(result.missing, new DocumentSnapshot(ref, undefined, undefined, undefined, readTime));
      }
    }
    return { snapshots: refs.map(ref => byName.get(ref._name())!), transaction };
  }

  async _batchGet(refs: DocumentReference[]): Promise<DocumentSnapshot[]> {
    return (await this._batchGetRaw(refs)).snapshots;
  }

  async _runQueryRaw(query: Query, options?: ReadOptions): Promise<{ result: QuerySnapshot; transaction?: string }> {
    const results = await this._request('POST', `${query._parentName()}:runQuery`, {
      structuredQuery: query._structuredQuery(),
      ...options,
    }) as Array<{
      document?: { name: string; fields?: RestFields; createTime: string; updateTime: string };
      readTime?: string; transaction?: string;
    }>;
    let transaction: string | undefined;
    const docs: QueryDocumentSnapshot[] = [];
    const root = `${this._documentsRoot()}/`;
    for (const result of results) {
      if (result.transaction) transaction = result.transaction;
      if (!result.document) continue;
      docs.push(new QueryDocumentSnapshot(
        new DocumentReference(this, result.document.name.slice(root.length)),
        result.document.fields ?? {},
        Timestamp._fromRfc3339(result.document.createTime),
        Timestamp._fromRfc3339(result.document.updateTime),
        result.readTime ? Timestamp._fromRfc3339(result.readTime) : undefined,
      ));
    }
    return { result: new QuerySnapshot(query, docs), transaction };
  }

  async _runQuery(query: Query): Promise<QuerySnapshot> {
    return (await this._runQueryRaw(query)).result;
  }

  async _commit(writes: Write[], transaction?: string): Promise<WriteResult[]> {
    if (writes.length === 0 && !transaction) return [];
    const response = await this._request('POST', `${this._documentsRoot()}:commit`, {
      writes,
      ...(transaction ? { transaction } : {}),
    }) as { writeResults?: Array<{ updateTime?: string }>; commitTime: string };
    const commitTime = Timestamp._fromRfc3339(response.commitTime);
    return (response.writeResults ?? []).map(r => ({
      writeTime: r.updateTime ? Timestamp._fromRfc3339(r.updateTime) : commitTime,
    }));
  }
}
