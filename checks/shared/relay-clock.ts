import type {
  BranchStorage,
  ValueDescriptor,
} from "../../src/reactive/storage.ts"

export function relayClock(
  validation: ValueDescriptor<{ relay_parent_number: number }>,
  savedHeight: ValueDescriptor<number>,
) {
  return {
    keys: [validation.address, savedHeight.address],
    bind(storage: BranchStorage) {
      const data = storage.value(validation)
      const last = storage.value(savedHeight)
      return () => data.get()?.relay_parent_number ?? last.get() ?? 0
    },
  }
}
