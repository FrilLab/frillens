// The Three.js Basis glue uses Emscripten's dynamic Embind invokers. These
// static closures implement the synchronous argument and destructor ABI of
// the SHA-pinned glue. Keep the original WASM and its import names intact.
export function staticBasisBindings(glue: string) {
  const invoker = glue.indexOf("function createJsInvoker(");
  const afterInvoker = glue.indexOf(
    "var __embind_register_class_constructor",
    invoker,
  );
  const globalStart = glue.indexOf("var emval_get_global=");
  const globalEnd = glue.indexOf("var __emval_get_global=", globalStart);
  const methodStart = glue.indexOf("var __emval_get_method_caller=");
  const methodEnd = glue.indexOf(
    "var __emval_get_module_property=",
    methodStart,
  );
  if (
    !(
      0 < invoker &&
      invoker < afterInvoker &&
      afterInvoker < globalStart &&
      globalStart < globalEnd &&
      globalEnd < methodStart &&
      methodStart < methodEnd
    )
  )
    throw new Error("Unexpected Basis glue binding layout");
  return `${glue.slice(0, invoker)}
    function craftInvokerFunction(name, argTypes, classType, invoke, target, isAsync) {
      if (argTypes.length < 2 || isAsync) throwBindingError("Unsupported Basis binding");
      const method = argTypes[1] !== null && classType !== null;
      const useStack = usesDestructorStack(argTypes);
      return createNamedFunction(name, function (...args) {
        if (args.length !== argTypes.length - 2) throwBindingError("Invalid Basis argument count");
        const destructors = useStack ? [] : null;
        const wired = [];
        const first = method ? 1 : 2;
        let result;
        try {
          for (let i = first; i < argTypes.length; i++) {
            wired.push(argTypes[i].toWireType(destructors, i === 1 ? this : args[i - 2]));
          }
          result = invoke(target, ...wired);
        } finally {
          if (destructors) runDestructors(destructors);
          else {
            for (let i = 0; i < wired.length; i++) {
              const destroy = argTypes[first + i].destructorFunction;
              if (destroy !== null) destroy(wired[i]);
            }
          }
        }
        if (argTypes[0].name !== "void") return argTypes[0].fromWireType(result);
      });
    }
    ${glue.slice(afterInvoker, globalStart)}
    var emval_get_global = () => globalThis;
    ${glue.slice(globalEnd, methodStart)}
    var __emval_get_method_caller = (count, pointer, kind) => {
      const [result, ...types] = emval_lookupTypes(count, pointer);
      return emval_addMethodCaller((object, fn, destructors, start) => {
        const args = [];
        for (const type of types) {
          args.push(type.readValueFromPointer(start));
          start += type.argPackAdvance;
        }
        const value = kind === 1 ? Reflect.construct(fn, args) :
          kind === 0 ? Reflect.apply(fn, object, args) : Reflect.apply(fn, args.shift(), args);
        if (!result.isVoid) return emval_returnValue(result, destructors, value);
      });
    };
    ${glue.slice(methodEnd)}`;
}
