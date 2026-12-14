"""Bounded compiled trainers; every fit still starts from fresh model/Adam state.

A mobility worker handles its devices sequentially. Rebuilding compiled Keras
training functions for every version can retain native runtime allocations even
after the obsolete Python model is collected. Keep one trainer per architecture
and reset its complete variable state before each independent fit. The caller
must save/reload the result before returning a serving or comparison model.
"""
from contextlib import contextmanager
import threading


class FreshTrainingModels:
    def __init__(self):
        self._entries = {}
        self._lock = threading.RLock()
        self._active = False

    @staticmethod
    def _variables(owner):
        variables = owner.variables
        return list(variables() if callable(variables) else variables)

    @staticmethod
    def _restore(variables, saved):
        if len(variables) != len(saved):
            raise ValueError('Training variable layout changed; refusing to reuse model')
        for variable, value in zip(variables, saved):
            if tuple(variable.shape) != tuple(value.shape):
                raise ValueError('Training variable shape changed; refusing to reuse model')
            variable.assign(value)

    @contextmanager
    def acquire(self, tf, kind, factory):
        if kind not in ('LSTM', 'TCN', 'GRU', 'PatchTST'):
            raise ValueError('Unsupported mobility training architecture')
        # The lock also prevents accidental concurrent fits sharing a trainer.
        with self._lock:
            if self._active:
                raise RuntimeError('Nested mobility training is not supported')
            self._active = True
            try:
                tf.keras.utils.set_random_seed(42)
                entry = self._entries.get(kind)
                if entry is None:
                    model = factory(tf)
                    # Materialize Adam's slots before taking the pristine state.
                    model.optimizer.build(model.trainable_variables)
                    entry = (tf, model,
                             [v.numpy().copy() for v in self._variables(model)],
                             [v.numpy().copy() for v in self._variables(model.optimizer)])
                    self._entries[kind] = entry
                owner, model, initial_model, initial_optimizer = entry
                if owner is not tf:
                    raise ValueError('TensorFlow runtime changed within this worker')
                self._restore(self._variables(model), initial_model)
                self._restore(self._variables(model.optimizer), initial_optimizer)
                model.reset_metrics()
                model.stop_training = False
                yield model
            except BaseException:
                # A failed fit must not leave a potentially damaged trainer reusable.
                self._entries.pop(kind, None)
                raise
            finally:
                self._active = False


_TRAINING_MODELS = FreshTrainingModels()


def fresh_training_model(tf, kind, factory):
    return _TRAINING_MODELS.acquire(tf, kind, factory)
