/** Undo and redo over immutable states. */
export class History<T> {
	private states: T[];
	private index = 0;

	constructor(
		first: T,
		private limit = 200,
	) {
		this.states = [first];
	}

	get current(): T {
		return this.states[this.index];
	}

	get canUndo(): boolean {
		return this.index > 0;
	}

	get canRedo(): boolean {
		return this.index < this.states.length - 1;
	}

	push(state: T): void {
		this.states.length = this.index + 1;
		this.states.push(state);
		if (this.states.length > this.limit) this.states.shift();
		this.index = this.states.length - 1;
	}

	/** Change the current state in place: several small changes that are one step to the user. */
	replace(state: T): void {
		this.states[this.index] = state;
	}

	undo(): boolean {
		if (!this.canUndo) return false;
		this.index--;
		return true;
	}

	redo(): boolean {
		if (!this.canRedo) return false;
		this.index++;
		return true;
	}
}
