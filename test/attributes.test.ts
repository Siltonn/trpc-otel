import {
  ATTR_ERROR_TYPE as SEMCONV_ERROR_TYPE,
  ATTR_RPC_METHOD as SEMCONV_RPC_METHOD,
  ATTR_RPC_STATUS_CODE as SEMCONV_RPC_STATUS_CODE,
  ATTR_RPC_SYSTEM_NAME as SEMCONV_RPC_SYSTEM_NAME,
} from '@opentelemetry/semantic-conventions';
import { describe, expect, it } from 'vitest';
import {
  ATTR_ERROR_TYPE,
  ATTR_RPC_METHOD,
  ATTR_RPC_STATUS_CODE,
  ATTR_RPC_SYSTEM_NAME,
} from '../src/shared/attributes';

// src/ cannot depend on @opentelemetry/semantic-conventions at runtime, so the OTel names are
// copied into src/shared/attributes.ts. This test keeps the copies in sync with the stable
// semantic conventions. The trpc.* names are ours and have no upstream counterpart.
describe('attribute names', () => {
  it('OTel attribute names match the stable semantic conventions', () => {
    expect({
      ATTR_ERROR_TYPE,
      ATTR_RPC_METHOD,
      ATTR_RPC_STATUS_CODE,
      ATTR_RPC_SYSTEM_NAME,
    }).toEqual({
      ATTR_ERROR_TYPE: SEMCONV_ERROR_TYPE,
      ATTR_RPC_METHOD: SEMCONV_RPC_METHOD,
      ATTR_RPC_STATUS_CODE: SEMCONV_RPC_STATUS_CODE,
      ATTR_RPC_SYSTEM_NAME: SEMCONV_RPC_SYSTEM_NAME,
    });
  });
});
