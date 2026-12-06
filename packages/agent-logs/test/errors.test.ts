import { describe, expect, it } from 'vitest'

import {
  CoreError,
  InvalidIdentifier,
  InvalidQuantity,
  MalformedLogLine,
} from '../src/errors.js'

describe('InvalidIdentifier', () => {
  it('carries its fields and is an instance of CoreError', () => {
    const empty = InvalidIdentifier.empty('A step id')
    expect(empty).toBeInstanceOf(Error)
    expect(empty).toBeInstanceOf(CoreError)
    expect(empty).toBeInstanceOf(InvalidIdentifier)
    expect(empty.kind).toBe('invalid-identifier')
    expect(empty.name).toBe('InvalidIdentifier')
    expect(empty.message).toBe('A step id may not be empty.')

    const padded = InvalidIdentifier.padded('A project id', ' proj ')
    expect(padded).toBeInstanceOf(CoreError)
    expect(padded).toBeInstanceOf(InvalidIdentifier)
    expect(padded.kind).toBe('invalid-identifier')
    expect(padded.name).toBe('InvalidIdentifier')
    expect(padded.message).toBe('A project id may not carry surrounding space: " proj ".')
  })
})

describe('InvalidQuantity', () => {
  it('carries its fields and is an instance of CoreError', () => {
    const notFinite = InvalidQuantity.notFinite('An instant', Number.POSITIVE_INFINITY)
    const negative = InvalidQuantity.negative('A dollar amount', -5)
    const outOfRange = InvalidQuantity.outOfRange('A percentage', 105, 0, 100)
    const notInteger = InvalidQuantity.notInteger('A duration', 1.25)

    for (const err of [notFinite, negative, outOfRange, notInteger]) {
      expect(err).toBeInstanceOf(Error)
      expect(err).toBeInstanceOf(CoreError)
      expect(err).toBeInstanceOf(InvalidQuantity)
      expect(err.kind).toBe('invalid-quantity')
      expect(err.name).toBe('InvalidQuantity')
    }

    expect(notFinite.message).toBe('An instant must be a finite number, got Infinity.')
    expect(negative.message).toBe('A dollar amount may not be negative, got -5.')
    expect(outOfRange.message).toBe('A percentage must be within 0…100, got 105.')
    expect(notInteger.message).toBe('A duration must be a whole number, got 1.25.')
  })
})

describe('MalformedLogLine', () => {
  it('carries its fields and is an instance of CoreError', () => {
    const unparseable = MalformedLogLine.unparseable(4)
    const notAnObject = MalformedLogLine.notAnObject(7)
    const noKind = MalformedLogLine.noKind(12)
    const unknownKind = MalformedLogLine.unknownKind(19, 'mystery')

    for (const err of [unparseable, notAnObject, noKind, unknownKind]) {
      expect(err).toBeInstanceOf(Error)
      expect(err).toBeInstanceOf(CoreError)
      expect(err).toBeInstanceOf(MalformedLogLine)
      expect(err.kind).toBe('malformed-log-line')
      expect(err.name).toBe('MalformedLogLine')
    }

    expect(unparseable.message).toBe('Line 4 of the log is not JSON, and it is not the last.')
    expect(notAnObject.message).toBe(
      'Line 7 of the log parsed to something that is not a record.',
    )
    expect(noKind.message).toBe('Line 12 of the log carries no record kind.')
    expect(unknownKind.message).toBe(
      'Line 19 of the log names a record kind this does not know: "mystery".',
    )
  })
})
