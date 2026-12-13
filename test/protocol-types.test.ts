import { describe, expect, expectTypeOf, it } from 'vitest';
import {
  methodResultSchemas,
  methodSchemas,
  type MethodParams,
  type MethodResult,
} from '../src/protocol/agent';
import type { PromotionPlan } from '../src/agent/promotion/types';

describe('protocol method typing', () => {
  it('declares a request and a result schema for exactly the same methods', () => {
    expect(Object.keys(methodResultSchemas).sort()).toEqual(Object.keys(methodSchemas).sort());
  });

  it('types a result by its method', () => {
    expectTypeOf<MethodResult<'sandbox.destroy'>>().toEqualTypeOf<{
      destroyed: true;
      warnings?: string[];
    }>();
    expectTypeOf<MethodResult<'sandbox.refresh'>>().toEqualTypeOf<{
      fingerprint: string;
      tables: MethodResult<'schema.introspect'>['tables'];
    }>();
    expectTypeOf<MethodResult<'promotion.plan'>>().toMatchTypeOf<PromotionPlan>();
  });

  it('types params by their method', () => {
    expectTypeOf<MethodParams<'sandbox.destroy'>>().toEqualTypeOf<{ sandboxId: string }>();
    expectTypeOf<MethodParams<'promotion.plan'>>().toEqualTypeOf<{
      sandboxId: string;
      targetConnectionId: string;
      executionIds: string[];
    }>();
  });
});
