import assert from 'node:assert/strict';
import { test } from 'node:test';
import ts from 'typescript';
import {
  cloneMessage, compileProtoFiles, createMessage, decodeMessage, encodeMessage, generateTypeScript,
  parseProto, unknownFieldsSymbol,
} from '../dist/index.js';

function schema(newer) {
  return compileProtoFiles([parseProto(`syntax = "proto3";
    package evolution;
    message Item {
      string status = 1;
      oneof payment { string card = 2; int64 invoice = 3; ${newer ? 'bytes token = 4;' : ''} }
      oneof channel { int32 store = 5; ${newer ? 'string web = 6;' : ''} }
      ${newer ? 'uint64 id = 7; fixed32 count = 8; fixed64 total = 9; bytes payload = 10;' : ''}
    }
    message Order {
      Item item = 1;
      repeated Item items = 2;
      map<string, Item> by_name = 3;
      oneof detail { Item chosen = 4; string note = 5; }
      ${newer ? 'uint64 id = 6;' : ''}
    }
  `, 'evolution.proto')]);
}
const reader = schema(false);
const writer = schema(true);
const item = 'evolution.Item';
const order = 'evolution.Order';
const join = (...parts) => Uint8Array.from(Buffer.concat(parts));
const payment = (name, value) => encodeMessage(writer, item, { payment: { case: name, value } });
const channel = (name, value) => encodeMessage(writer, item, { channel: { case: name, value } });
const card = payment('card', 'abc');
const token = payment('token', Uint8Array.of(0, 255));
const invoice = payment('invoice', 0n);
const web = channel('web', 'direct');
const store = channel('store', 0);
const future = { id: 2n ** 64n - 1n, count: 0xffffffff, total: 2n ** 60n, payload: Uint8Array.of(0, 1, 255) };
const metadata = encodeMessage(writer, item, future);

function runtime(name) {
  return {
    decode: (bytes, options) => decodeMessage(reader, name, bytes, options),
    clone: (value) => cloneMessage(reader, name, value),
    create: (value) => createMessage(reader, name, value),
    encode: (value) => encodeMessage(reader, name, value),
  };
}

async function generated() {
  const [file] = generateTypeScript(reader, {
    runtimeModule: new URL('../dist/runtime/index.js', import.meta.url).href,
    schemaModule: new URL('../dist/index.js', import.meta.url).href,
  });
  assert.match(file.content, /\$\$protobuf_runtime\.decodeWith/);
  const js = ts.transpileModule(file.content, { compilerOptions: {
    target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext,
  } }).outputText;
  return import('data:text/javascript;base64,' + Buffer.from(js).toString('base64'));
}

for (const [mode, { Item, Order }] of [
  ['runtime', { Item: runtime(item), Order: runtime(order) }],
  ['generated', await generated()],
]) {
  test(`${mode} preserves oneof winners across older-reader edits in both wire orders`, () => {
    for (const input of [join(token, card), join(card, token), join(token, invoice), join(token, card, token),
      join(web, store, token, card), join(web, token, store, web, invoice), join(token, card, token, invoice, metadata)]) {
      const expected = decodeMessage(writer, item, input);
      expected.status = 'paid';
      const decoded = Item.decode(input);
      // A registry adapter can project a plain object and pass the same raw fields through.
      const plain = { ...decoded };
      Object.defineProperty(plain, unknownFieldsSymbol, { value: decoded[unknownFieldsSymbol] });
      for (const edited of [Item.clone(decoded), Item.create(decoded), plain, decoded]) {
        edited.status = 'paid';
        for (const encoded of [Item.encode(edited), encodeMessage(reader, item, edited, { deterministic: true })]) {
          assert.deepEqual(decodeMessage(writer, item, encoded), expected);
          assert.deepEqual(Item.decode(encoded)[unknownFieldsSymbol], decoded[unknownFieldsSymbol]);
        }
      }
    }
  });

  test(`${mode} retains independently owned future fields in nested, repeated, map and oneof values`, () => {
    const value = { ...future, status: 'pending', payment: { case: 'token', value: Uint8Array.of(7, 9) } };
    const input = Buffer.from(encodeMessage(writer, order, {
      item: value, items: [value, value], byName: { ['__proto__']: value },
      detail: { case: 'chosen', value }, id: future.id,
    }));
    const expected = decodeMessage(writer, order, input);
    const decoded = Order.decode(input);
    input.fill(0);
    const edited = Order.clone(decoded);
    const children = (root) => [root.item, ...root.items, root.byName.__proto__, root.detail.value];
    for (const [index, child] of children(edited).entries()) {
      child.status = children(expected)[index].status = 'paid-' + index;
      assert.equal(children(decoded)[index].status, 'pending');
    }
    for (const original of [decoded, ...children(decoded)]) {
      assert.equal(Object.hasOwn(original, '$extensions'), false);
      for (const field of original[unknownFieldsSymbol]) field.fill(0);
    }
    for (const copy of [edited, ...children(edited)]) assert.equal(Object.hasOwn(copy, '$extensions'), false);
    const encoded = Order.encode(edited);
    assert.deepEqual(decodeMessage(writer, order, encoded), expected);
    const expanded = Order.clone(Order.decode(encoded, { omitEmptyExtensions: false }));
    for (const copy of [expanded, ...children(expanded)]) assert.equal(copy.$extensions.size, 0);
    const discarded = Order.clone(Order.decode(encoded, { preserveUnknownFields: false }));
    for (const message of [discarded, ...children(discarded)]) assert.equal(message[unknownFieldsSymbol], undefined);
  });

  test(`${mode} respects a oneof split across merged messages and nested wire boundaries`, () => {
    const child = (bytes) => Uint8Array.of(10, bytes.length, ...bytes);
    const input = join(child(token), child(card), child(metadata));
    const edited = Order.clone(Order.decode(input));
    edited.item.status = 'paid';
    const expected = decodeMessage(writer, order, input);
    expected.item.status = 'paid';
    assert.deepEqual(decodeMessage(writer, order, Order.encode(edited)), expected);

    for (const field of [Uint8Array.of(56, ...Array(9).fill(255), 2), Uint8Array.of(56, 128),
      Uint8Array.of(69, 0, 0, 0), Uint8Array.of(73, 1, 2), Uint8Array.of(82, 2, 1)]) {
      for (const preserveUnknownFields of [true, false]) {
        assert.throws(() => Order.decode(join(child(field), child(card)), { preserveUnknownFields }), { name: 'WireFormatError' });
      }
      assert.throws(() => Order.decode(join(child(field), child(card))), { name: 'WireFormatError' });
    }
  });
}
