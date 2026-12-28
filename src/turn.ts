/**
 * Results that hold until the running code gives way to other code. Within that time nobody else can
 * change the page, so what was found out about a paragraph for one of its pictures goes for all of them.
 */
export class TurnCache<K extends object, V> {
	private known: Map<K, V> | null = null;

	get(key: K, find: () => V): V {
		if (!this.known) {
			this.known = new Map();
			queueMicrotask(() => (this.known = null));
		}
		let value = this.known.get(key);
		if (value === undefined) {
			value = find();
			// (still the same turn: `find` doesn't wait for anything)
			this.known.set(key, value);
		}
		return value;
	}
}
