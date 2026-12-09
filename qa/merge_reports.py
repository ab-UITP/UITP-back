"""Normalize Node's direct-root testcases and merge standard JUnit XML for JUnit2HTML."""
import pathlib, xml.etree.ElementTree as ET
a=pathlib.Path(__file__).resolve().parent/'artifacts'
result=ET.Element('testsuites')
for filename,name in [('backend-unit.xml','Backend unit'),('backend-api.xml','Backend API'),('frontend.xml','Frontend Vitest'),('e2e.xml','Browser Playwright'),('load.xml','Concurrent load')]:
    root=ET.parse(a/filename).getroot()
    if root.tag=='testsuite': result.append(root);continue
    direct=list(root.findall('testcase'))
    if direct:
        suite=ET.SubElement(result,'testsuite',{'name':name,'tests':str(len(direct)),'failures':str(sum(c.find('failure') is not None or c.find('error') is not None for c in direct))})
        suite.extend(direct)
    for suite in root.findall('testsuite'):result.append(suite)
ET.indent(result)
ET.ElementTree(result).write(a/'combined.xml',encoding='utf-8',xml_declaration=True)
