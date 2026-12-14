"""Valid inputs with one byte added or removed must be refused: the length checks of verify.clsp.

Run like test_shrincs.py (with run, opc and brun on PATH, or CHIALISP_* set)."""
import unittest

from test_shrincs import ShrincsTests


class InputLengthTests(ShrincsTests):
    def test_valid_key_and_message_with_a_byte_more_or_less(self):
        stateless = next(v for v in self.vectors if len(bytes.fromhex(v['signature'])) == 5777)
        for vector in (self.vectors[0], stateless):  # a stateful and a stateless signature
            pk, msg, sig = self.inputs(vector)
            with self.subTest(vector=vector['name']):
                self.verify(pk, msg, sig, True)
                self.verify(pk + b'\x00', msg, sig, False)
                self.verify(pk + pk[:1], msg, sig, False)
                self.verify(pk[:-1], msg, sig, False)
                self.verify(pk, msg + b'\x00', sig, False)
                self.verify(pk, msg[:-1], sig, False)


# Only the tests defined here.
for name in [n for n in dir(ShrincsTests) if n.startswith('test_')]:
    if not hasattr(InputLengthTests, name) or name in vars(ShrincsTests):
        setattr(InputLengthTests, name, None)
del ShrincsTests

if __name__ == '__main__':
    unittest.main()
