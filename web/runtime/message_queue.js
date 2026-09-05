// FIFO queue with O(1) dequeue. Array#shift reindexes every pending item,
// which turns a region update burst into quadratic main-thread work.
export class MessageQueue {
  constructor() {
    this.items = [];
    this.head = 0;
  }

  get length() { return this.items.length - this.head; }

  enqueue(value) { this.items.push(value); }

  dequeue() {
    if (this.head === this.items.length) return undefined;
    const value = this.items[this.head++];
    // Release consumed references without copying on every message.
    if (this.head >= 128 && this.head * 2 >= this.items.length) {
      this.items = this.items.slice(this.head);
      this.head = 0;
    }
    return value;
  }

  clear() {
    this.items.length = 0;
    this.head = 0;
  }

  drain(handler, { budgetMs, maxMessages, now = performance.now.bind(performance) }) {
    const started = now();
    let count = 0;
    while (this.length && count < maxMessages && now() - started < budgetMs) {
      handler(this.dequeue());
      count++;
    }
    return count;
  }
}
