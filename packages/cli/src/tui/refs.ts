/**
 * Short, increasing reference numbers for messages shown in the terminal, so
 * `/reply 12 hi` can be typed instead of a 19-digit message id. Only the most
 * recent `capacity` entries are kept; `onEvict` hears about dropped ones.
 */
export class RefTable<T> {
	readonly capacity: number;
	readonly #entries = new Map<number, T>();
	readonly #onEvict?: (value: T, ref: number) => void;
	#next = 1;

	constructor(capacity = 1000, onEvict?: (value: T, ref: number) => void) {
		if (!Number.isInteger(capacity) || capacity <= 0) {
			throw new RangeError("capacity must be a positive integer");
		}
		this.capacity = capacity;
		this.#onEvict = onEvict;
	}

	/** The number the next `add` will return. */
	get nextRef(): number {
		return this.#next;
	}

	add(value: T): number {
		const ref = this.#next++;
		this.#entries.set(ref, value);
		while (this.#entries.size > this.capacity) {
			const oldest = this.#entries.keys().next().value as number;
			const evicted = this.#entries.get(oldest) as T;
			this.#entries.delete(oldest);
			this.#onEvict?.(evicted, oldest);
		}
		return ref;
	}

	get(ref: number): T | undefined {
		return this.#entries.get(ref);
	}

	get size(): number {
		return this.#entries.size;
	}
}
