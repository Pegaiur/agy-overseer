// 一次性到达/放行双向握手门闩（替代脆性 sleep 时序等待）。

/**
 * 创建一次性双向握手门闩：
 * - entered：在目标调用 hold()（或 enter()）时立即 resolve；
 * - hold()：标记到达并挂起，直到外部调用 release(value) 或 fail(err)；
 * - release()/fail() 均为幂等操作，无残留定时器。
 */
export function createGate() {
  let resolveEntered;
  let resolveRelease;
  let rejectRelease;
  let enteredFlag = false;
  let releasedFlag = false;

  const entered = new Promise((resolve) => {
    resolveEntered = resolve;
  });
  const released = new Promise((resolve, reject) => {
    resolveRelease = resolve;
    rejectRelease = reject;
  });

  function enter() {
    if (!enteredFlag) {
      enteredFlag = true;
      resolveEntered();
    }
  }

  return {
    entered,
    get isEntered() {
      return enteredFlag;
    },
    get isReleased() {
      return releasedFlag;
    },
    enter,
    hold() {
      enter();
      return released;
    },
    release(value = undefined) {
      if (!releasedFlag) {
        releasedFlag = true;
        resolveRelease(value);
      }
    },
    fail(err) {
      if (!releasedFlag) {
        releasedFlag = true;
        // 仅在外部提前 fail 且尚无人等待 hold() 时挂载空 catch，避免无谓 unhandledRejection
        if (!enteredFlag) {
          released.catch(() => {});
        }
        rejectRelease(err instanceof Error ? err : new Error(String(err)));
      }
    },
  };
}
