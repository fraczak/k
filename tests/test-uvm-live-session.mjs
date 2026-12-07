import assert from "node:assert/strict";
import { createUVMLiveSession, UVMLiveBoundaryError } from "../uvm/live-session.mjs";

const image = "image.example/Image@1";
const buffer = "image.example/Buffer@1";
const errorCode = code => error => error instanceof UVMLiveBoundaryError && error.code === code;

{
  const session = createUVMLiveSession();
  const other = createUVMLiveSession();
  const disposed = [];
  const old = session.adopt(image, "old", { dispose: value => disposed.push(value) });
  assert.throws(() => other.borrow(old, image), errorCode("invalid-reference"));
  assert.throws(() => session.borrow(old, buffer), errorCode("type-mismatch"));
  session.release(old);
  const replacement = session.adopt(image, "replacement", { dispose: value => disposed.push(value) });
  assert.throws(() => session.borrow(old, image), errorCode("invalid-reference"));
  assert.throws(() => session.release(old), errorCode("invalid-reference"));
  assert.equal(session.borrow(replacement, image), "replacement");
  session.release(replacement);
  assert.deepEqual(disposed, ["old", "replacement"]);
}

{
  const session = createUVMLiveSession();
  const disposed = [];
  const adopt = value => session.adopt(image, value, { dispose: item => disposed.push(item) });
  const original = adopt("original");
  const first = session.beginRequest();
  const originalLease = first.acquire(original, image);
  assert.equal(first.stageExport(originalLease, image), 0);
  assert.equal(first.stageExport(originalLease, image), 1);
  first.drop(originalLease);
  assert.throws(() => first.drop(originalLease), errorCode("invalid-lease"));
  const [exported, exportedCopy] = first.commit();
  session.release(original);
  session.release(exportedCopy);
  assert.deepEqual(disposed, []);
  assert.equal(session.borrow(exported, image), "original");

  const second = session.beginRequest();
  assert.throws(() => second.borrow(originalLease, image), errorCode("invalid-lease"));
  const staged = second.adopt(image, "staged", { dispose: item => disposed.push(item) });
  second.stageExport(staged, image);
  const inFlight = adopt("in-flight");
  second.acquire(inFlight, image);
  const deviceOwner = session.retain(inFlight, image);
  session.release(inFlight);
  second.abort();
  second.abort();
  assert.throws(() => second.commit(), errorCode("closed-request"));
  assert.deepEqual(disposed, ["staged"]);
  assert.equal(session.borrow(exported, image), "original");
  assert.equal(session.borrow(deviceOwner, image), "in-flight");
  session.release(exported);
  session.release(deviceOwner);
  assert.deepEqual(disposed, ["staged", "original", "in-flight"]);
}

{
  const session = createUVMLiveSession();
  const request = session.beginRequest();
  const disposed = [];
  const exported = request.adopt(image, "staged", { dispose: value => disposed.push(value) });
  request.stageExport(exported, image);
  request.adopt(image, "throws", { dispose: () => { throw new Error("host disposal fault"); } });
  request.adopt(image, "local", { dispose: value => disposed.push(value) });
  assert.throws(() => request.commit(), error => error instanceof AggregateError &&
    error.errors[0].message === "host disposal fault");
  request.abort();
  assert.deepEqual(disposed, ["local", "staged"]);
}

console.log("OK: uVM live session ownership");
