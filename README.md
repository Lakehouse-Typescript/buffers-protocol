# Buffers Protocol - Generate TypeScript codecs from Protocol Buffers schemas

Turn `.proto` files into TypeScript functions that encode and decode Protocol Buffers messages. You can also compile schemas at runtime. The package includes a JavaScript runtime and a `protoc` plugin for Proto2, Proto3 and Editions.

Node.js 20+ · [`buffers-protocol` on npm](https://www.npmjs.com/package/buffers-protocol) · [Quick start](#quick-start) · [Install from source](#install-from-source) · [CLI](#command-line) · [Features](https://github.com/Lakehouse-Typescript/buffers-protocol/blob/main/FEATURES.md) · [Guide](https://github.com/Lakehouse-Typescript/buffers-protocol/blob/main/GUIDE.md) · [Ecosystem](https://github.com/Lakehouse-Typescript/lakehouse-ecosystem-docs) · [Apache 2.0](LICENSE)

## Install

```sh
npm install buffers-protocol
```

## Quick start

Generate TypeScript for a shop order and check how its 64-bit ID appears in JSON. Create a `proto` directory and save this schema as `proto/shop.proto`. Each order has a 64-bit ID. The `oneof` field holds either a card token or an invoice number.

```proto
syntax = "proto3";
package shop.v1;

enum OrderStatus {
  ORDER_STATUS_UNSPECIFIED = 0;
  ORDER_STATUS_PAID = 1;
}

message Order {
  int64 id = 1;
  string customer = 2;
  OrderStatus status = 3;
  repeated string items = 4;
  oneof payment {
    string card_token = 5;
    int64 invoice_number = 6;
  }
}
```

From the project root, generate `generated/shop_pb.ts`.

```sh
npx buffers-protocol generate --proto-path proto --out-dir generated proto/shop.proto
```

Save the code below as `order.mts` beside the `generated` directory. With Node.js 22.18 or later, you can run it directly with `node order.mts`.

```ts
import { Order, OrderStatus } from './generated/shop_pb.ts';

const order = Order.create({
  id: 7n,
  customer: 'Ada',
  status: OrderStatus.ORDER_STATUS_PAID,
  items: ['book'],
  payment: { case: 'cardToken', value: 'tok_1' },
});

const bytes = Order.encode(order);
const decoded = Order.decode(bytes);

console.log(decoded.id, decoded.customer); // 7n Ada
if (decoded.payment?.case === 'cardToken') console.log(decoded.payment.value); // tok_1
console.log(JSON.stringify(Order.toJson(decoded)));
```

After encoding and decoding the order, you’ll see `7n Ada` and `tok_1`. In the JSON output, the 64-bit ID appears as the string `"7"`.

## Generated code

For JavaScript emitted by `tsc`, import `./generated/shop_pb.js`. See [generated types](https://github.com/Lakehouse-Typescript/buffers-protocol/blob/main/GUIDE.md#generated-code), [ProtoJSON](https://github.com/Lakehouse-Typescript/buffers-protocol/blob/main/GUIDE.md#protojson) and [TextFormat](https://github.com/Lakehouse-Typescript/buffers-protocol/blob/main/GUIDE.md#textformat).

Use `Order.clone(decoded)` to edit a copy and forward fields added by a newer
writer. See [forwarding across schema versions](GUIDE.md#forwarding-across-schema-versions).

## Schema descriptors

[Compile a schema at runtime](https://github.com/Lakehouse-Typescript/buffers-protocol/blob/main/GUIDE.md#compile-a-schema-at-runtime) and reuse the descriptor to encode and decode messages.

## Report compiler errors

[Display diagnostics](https://github.com/Lakehouse-Typescript/buffers-protocol/blob/main/GUIDE.md#report-compiler-errors) with the original file, line and column.

## Command line

Run `npx buffers-protocol --help` to see available options. Run `npx buffers-protocol --version` to check the installed version.

Use `npx protoc-gen-protobuf-typescript --help` when generating code through `protoc`. The [integer round trip](https://github.com/Lakehouse-Typescript/lakehouse-ecosystem-docs/blob/main/docs/guides/independent-packages.md#keep-64-bit-identifiers) checks repeated `int64` values against Arrow and Avro.

[Third-party notices](THIRD_PARTY_NOTICES.md)

## Install from source

### Run the local CLI

After `npm install` and `npm run build` in the repository root, use these commands to see the options and version for `buffers-protocol`.

```sh
npm run --silent cli -- --help
npm run --silent cli -- --version
```

Run `npm run` to list the other tools. For example, `npm run --silent cli:protoc-gen-protobuf-typescript -- --help` shows the options for `protoc-gen-protobuf-typescript`.

### Test the npm archive

Pack the checkout and install the archive in a temporary project. The final command prints the version of `buffers-protocol` from that project.

```sh
npm install
app=$(mktemp -d)
npm pack --silent --pack-destination "$app"
npm --prefix "$app" install "$app"/*.tgz
"$app/node_modules/.bin/buffers-protocol" --version
```
